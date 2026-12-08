import { CaptureUpdateAction } from "@excalidraw/excalidraw";
import { trackEvent } from "@excalidraw/excalidraw/analytics";
import { encryptData } from "@excalidraw/excalidraw/data/encryption";
import { newElementWith } from "@excalidraw/element";
import throttle from "lodash.throttle";

import type { UserIdleState } from "@excalidraw/common";
import type { OrderedExcalidrawElement } from "@excalidraw/element/types";
import type {
  OnUserFollowedPayload,
  SocketId,
} from "@excalidraw/excalidraw/types";

import { WS_EVENTS, FILE_UPLOAD_TIMEOUT, WS_SUBTYPES } from "../app_constants";
import { isSyncableElement } from "../data";

import type { SocketUpdateData, SocketUpdateDataSource } from "../data";
import type { TCollabClass } from "./Collab";
import type { Socket } from "socket.io-client";

// Leave room for encryption and Socket.IO's base64 encoding on polling.
const SCENE_PACKET_BYTES = 700_000;
const encoder = new TextEncoder();

class Portal {
  collab: TCollabClass;
  socket: Socket | null = null;
  socketInitialized: boolean = false; // we don't want the socket to emit any updates until it is fully initialized
  roomId: string | null = null;
  roomKey: string | null = null;
  private resendOnJoin = false;
  broadcastedElementVersions: Map<string, number> = new Map();

  constructor(collab: TCollabClass) {
    this.collab = collab;
  }

  open(socket: Socket, id: string, key: string) {
    this.socket = socket;
    this.roomId = id;
    this.roomKey = key;

    // Initialize socket listeners
    this.socket.on("init-room", () => {
      if (this.socket) {
        this.socket.emit("join-room", this.roomId);
        trackEvent("share", "room joined");
      }
    });
    this.socket.on("new-user", async (_socketId: string) => {
      this.broadcastScene(
        WS_SUBTYPES.INIT,
        this.collab.getSceneElementsIncludingDeleted(),
        /* syncAll */ true,
      );
    });
    this.socket.on("disconnect", () => {
      this.resendOnJoin = true;
      this.broadcastedElementVersions.clear();
    });
    this.socket.on("room-user-change", (clients: SocketId[]) => {
      this.collab.setCollaborators(clients);
      if (this.resendOnJoin && this.socketInitialized) {
        this.resendOnJoin = false;
        this.collab.queueSaveToFirebase();
        void this.broadcastScene(
          WS_SUBTYPES.UPDATE,
          this.collab.getSceneElementsIncludingDeleted(),
          true,
        );
      }
    });

    return socket;
  }

  close() {
    if (!this.socket) {
      return;
    }
    this.queueFileUpload.flush();
    this.socket.close();
    this.socket = null;
    this.roomId = null;
    this.roomKey = null;
    this.socketInitialized = false;
    this.resendOnJoin = false;
    this.broadcastedElementVersions = new Map();
  }

  isOpen() {
    return !!(
      this.socketInitialized &&
      this.socket &&
      this.roomId &&
      this.roomKey
    );
  }

  async _broadcastSocketData(
    data: SocketUpdateData,
    volatile: boolean = false,
    roomId?: string,
  ) {
    return this.broadcastEncoded(
      encoder.encode(JSON.stringify(data)),
      volatile,
      roomId,
    );
  }

  private async broadcastEncoded(
    encoded: Uint8Array<ArrayBuffer>,
    volatile = false,
    targetRoom?: string,
    scenePacket = false,
  ) {
    const { socket, roomId, roomKey } = this;
    if (!this.socketInitialized || !socket?.connected || !roomId || !roomKey) {
      return false;
    }

    const socketId = socket.id;
    const { encryptedBuffer, iv } = await encryptData(roomKey, encoded);
    // Keep two large scenes out of the same polling POST. Engine.IO's
    // estimate rounds base64 overhead down and can pack an oversized POST.
    const engine = socket.io.engine;
    while (
      scenePacket &&
      socket.connected &&
      socket.id === socketId &&
      engine.transport.name === "polling" &&
      !engine.transport.writable
    ) {
      await new Promise<void>((resolve) => {
        const resume = () => {
          engine.off("drain", resume);
          engine.off("close", resume);
          engine.off("upgrade", resume);
          resolve();
        };
        engine.once("drain", resume);
        engine.once("close", resume);
        engine.once("upgrade", resume);
      });
    }
    if (this.socket !== socket || !socket.connected || socket.id !== socketId) {
      return false;
    }
    (volatile ? socket.volatile : socket).emit(
      volatile ? WS_EVENTS.SERVER_VOLATILE : WS_EVENTS.SERVER,
      targetRoom ?? roomId,
      encryptedBuffer,
      iv,
    );
    return true;
  }

  queueFileUpload = throttle(async () => {
    try {
      await this.collab.fileManager.saveFiles({
        elements: this.collab.excalidrawAPI.getSceneElementsIncludingDeleted(),
        files: this.collab.excalidrawAPI.getFiles(),
      });
    } catch (error: any) {
      if (error.name !== "AbortError") {
        this.collab.excalidrawAPI.updateScene({
          appState: {
            errorMessage: error.message,
          },
        });
      }
    }

    let isChanged = false;
    const newElements = this.collab.excalidrawAPI
      .getSceneElementsIncludingDeleted()
      .map((element) => {
        if (this.collab.fileManager.shouldUpdateImageElementStatus(element)) {
          isChanged = true;
          // this will signal collaborators to pull image data from server
          // (using mutation instead of newElementWith otherwise it'd break
          // in-progress dragging)
          return newElementWith(element, { status: "saved" });
        }
        return element;
      });

    if (isChanged) {
      this.collab.excalidrawAPI.updateScene({
        elements: newElements,
        captureUpdate: CaptureUpdateAction.NEVER,
      });
    }
  }, FILE_UPLOAD_TIMEOUT);

  broadcastScene = async (
    updateType: WS_SUBTYPES.INIT | WS_SUBTYPES.UPDATE,
    elements: readonly OrderedExcalidrawElement[],
    syncAll: boolean,
  ) => {
    if (updateType === WS_SUBTYPES.INIT && !syncAll) {
      throw new Error("syncAll must be true when sending SCENE.INIT");
    }

    const socket = this.socket;
    const socketId = socket?.id;
    if (!this.socketInitialized || !socket?.connected) {
      return;
    }
    this.queueFileUpload();

    const prefix = (type: WS_SUBTYPES.INIT | WS_SUBTYPES.UPDATE) =>
      `{"type":"${type}","payload":{"elements":[`;
    const suffix = "]}}";
    let type = updateType;
    let parts: string[] = [];
    let sentVersions: [string, number][] = [];
    let bytes = prefix(type).length + suffix.length;

    const send = async () => {
      const packet = encoder.encode(prefix(type) + parts.join(",") + suffix);
      if (
        this.socket !== socket ||
        socket.id !== socketId ||
        !(await this.broadcastEncoded(packet, false, undefined, true))
      ) {
        return false;
      }
      for (const [id, version] of sentVersions) {
        const previous = this.broadcastedElementVersions.get(id) ?? 0;
        this.broadcastedElementVersions.set(id, Math.max(previous, version));
      }
      type = WS_SUBTYPES.UPDATE;
      parts = [];
      sentVersions = [];
      bytes = prefix(type).length + suffix.length;
      return true;
    };

    for (const element of elements) {
      if (
        !isSyncableElement(element) ||
        (!syncAll &&
          element.version <=
            (this.broadcastedElementVersions.get(element.id) ?? -1))
      ) {
        continue;
      }
      const json = JSON.stringify(element);
      const size = encoder.encode(json).byteLength + 1;
      if (size + prefix(type).length + suffix.length > SCENE_PACKET_BYTES) {
        // An individual oversized object is still saved by HTTP with the scene.
        continue;
      }
      if (bytes + size > SCENE_PACKET_BYTES && !(await send())) {
        return;
      }
      parts.push(json);
      sentVersions.push([element.id, element.version]);
      bytes += size;
    }

    if (parts.length || type === WS_SUBTYPES.INIT) {
      await send();
    }
  };

  broadcastIdleChange = (userState: UserIdleState) => {
    if (this.socket?.id) {
      const data: SocketUpdateDataSource["IDLE_STATUS"] = {
        type: WS_SUBTYPES.IDLE_STATUS,
        payload: {
          socketId: this.socket.id as SocketId,
          userState,
          username: this.collab.state.username,
        },
      };
      return this._broadcastSocketData(
        data as SocketUpdateData,
        true, // volatile
      );
    }
  };

  broadcastMouseLocation = (payload: {
    pointer: SocketUpdateDataSource["MOUSE_LOCATION"]["payload"]["pointer"];
    button: SocketUpdateDataSource["MOUSE_LOCATION"]["payload"]["button"];
  }) => {
    if (this.socket?.id) {
      const data: SocketUpdateDataSource["MOUSE_LOCATION"] = {
        type: WS_SUBTYPES.MOUSE_LOCATION,
        payload: {
          socketId: this.socket.id as SocketId,
          pointer: payload.pointer,
          button: payload.button || "up",
          selectedElementIds:
            this.collab.excalidrawAPI.getAppState().selectedElementIds,
          username: this.collab.state.username,
        },
      };

      return this._broadcastSocketData(
        data as SocketUpdateData,
        true, // volatile
      );
    }
  };

  broadcastVisibleSceneBounds = (
    payload: {
      sceneBounds: SocketUpdateDataSource["USER_VISIBLE_SCENE_BOUNDS"]["payload"]["sceneBounds"];
    },
    roomId: string,
  ) => {
    if (this.socket?.id) {
      const data: SocketUpdateDataSource["USER_VISIBLE_SCENE_BOUNDS"] = {
        type: WS_SUBTYPES.USER_VISIBLE_SCENE_BOUNDS,
        payload: {
          socketId: this.socket.id as SocketId,
          username: this.collab.state.username,
          sceneBounds: payload.sceneBounds,
        },
      };

      return this._broadcastSocketData(
        data as SocketUpdateData,
        true, // volatile
        roomId,
      );
    }
  };

  broadcastUserFollowed = (payload: OnUserFollowedPayload) => {
    if (this.socket?.id) {
      this.socket.emit(WS_EVENTS.USER_FOLLOW_CHANGE, payload);
    }
  };
}

export default Portal;
