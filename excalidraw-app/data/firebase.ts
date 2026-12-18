import { reconcileElements } from "@excalidraw/excalidraw";
import { MIME_TYPES, toBrandedType } from "@excalidraw/common";
import { decompressData } from "@excalidraw/excalidraw/data/encode";
import {
  encryptData,
  decryptData,
} from "@excalidraw/excalidraw/data/encryption";
import { restoreElements } from "@excalidraw/excalidraw/data/restore";
import { getSceneVersion } from "@excalidraw/element";

import type { RemoteExcalidrawElement } from "@excalidraw/excalidraw/data/reconcile";
import type {
  ExcalidrawElement,
  FileId,
  OrderedExcalidrawElement,
} from "@excalidraw/element/types";
import type {
  AppState,
  BinaryFileData,
  BinaryFileMetadata,
  DataURL,
} from "@excalidraw/excalidraw/types";

import { copySceneAck, matchesSceneAck } from "../lili/scene-ack";
import { workspaceHeaders } from "../lili/workspace";

import { getSyncableElements } from ".";

import type { SyncableExcalidrawElement } from ".";
import type Portal from "../collab/Portal";
import type { Socket } from "socket.io-client";

// The optional Excalidraw+ export is the only remaining Firebase consumer.
// Keep its SDK outside the board's startup dependency graph.
export const loadFirebaseStorage = async () => {
  const { loadStorage } = await import("./firebase-storage");
  return loadStorage();
};

const encryptElements = async (
  key: string,
  elements: readonly ExcalidrawElement[],
): Promise<{ ciphertext: ArrayBuffer; iv: Uint8Array }> => {
  const json = JSON.stringify(elements);
  const encoded = new TextEncoder().encode(json);
  const { encryptedBuffer, iv } = await encryptData(key, encoded);

  return { ciphertext: encryptedBuffer, iv };
};

class FirebaseSceneVersionCache {
  private static cache = new WeakMap<Socket, ReturnType<typeof copySceneAck>>();
  static get = (socket: Socket) => {
    return FirebaseSceneVersionCache.cache.get(socket);
  };
  static set = (
    socket: Socket,
    elements: readonly SyncableExcalidrawElement[],
  ) => {
    FirebaseSceneVersionCache.cache.set(socket, copySceneAck(elements));
  };
}

export const isSavedToFirebase = (
  portal: Portal,
  elements: readonly ExcalidrawElement[],
): boolean => {
  if (portal.socket && portal.roomId && portal.roomKey) {
    return matchesSceneAck(
      FirebaseSceneVersionCache.get(portal.socket),
      elements,
    );
  }
  // if no room exists, consider the room saved so that we don't unnecessarily
  // prevent unload (there's nothing we could do at that point anyway)
  return true;
};

// lili.math: boards and images are stored on our own server (the same host
// as the collaboration server), encrypted in the browser with the room key.
// The exported names are kept so the rest of the app is unchanged.
// -----------------------------------------------------------------------------

const STORAGE_URL = `${String(import.meta.env.VITE_APP_WS_SERVER_URL).replace(
  /\/$/,
  "",
)}/storage`;

type StoredScene = {
  rev?: number;
  sceneVersion: number;
  iv: string;
  ciphertext: string;
};

// Reuse the last confirmed server snapshot. The revision check on PUT
// detects edits from another client before any data can be overwritten.
const confirmedScenes = new WeakMap<
  Socket,
  {
    roomId: string;
    scene: StoredScene;
    elements: readonly SyncableExcalidrawElement[];
  }
>();

const toBase64 = (bytes: Uint8Array) => {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
};

const fromBase64 = (value: string) => {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
};

const storagePath = (...segments: string[]) =>
  `${STORAGE_URL}/${segments
    .join("/")
    .split("/")
    .filter(Boolean)
    .map(encodeURIComponent)
    .join("/")}`;

const decryptStoredScene = async (
  data: StoredScene,
  roomKey: string,
): Promise<readonly ExcalidrawElement[]> => {
  const ciphertext = fromBase64(data.ciphertext) as Uint8Array<ArrayBuffer>;
  const iv = fromBase64(data.iv) as Uint8Array<ArrayBuffer>;
  const decrypted = await decryptData(iv, ciphertext, roomKey);
  const decodedData = new TextDecoder("utf-8").decode(
    new Uint8Array(decrypted),
  );
  return JSON.parse(decodedData);
};

const createStoredScene = async (
  elements: readonly SyncableExcalidrawElement[],
  roomKey: string,
): Promise<StoredScene> => {
  const sceneVersion = getSceneVersion(elements);
  const { ciphertext, iv } = await encryptElements(roomKey, elements);
  return {
    sceneVersion,
    ciphertext: toBase64(new Uint8Array(ciphertext)),
    iv: toBase64(iv),
  };
};

const fetchStoredScene = async (roomId: string) => {
  const response = await fetch(storagePath("scenes", roomId), {
    cache: "no-store",
  });
  if (response.status === 404) {
    return null;
  }
  if (!response.ok) {
    throw new Error(`storage: ${response.status}`);
  }
  return (await response.json()) as StoredScene;
};

export const saveFilesToFirebase = async ({
  prefix,
  files,
}: {
  prefix: string;
  files: { id: FileId; buffer: Uint8Array }[];
}) => {
  const erroredFiles: FileId[] = [];
  const savedFiles: FileId[] = [];

  await Promise.all(
    files.map(async ({ id, buffer }) => {
      try {
        const response = await fetch(storagePath("files", prefix, id), {
          method: "PUT",
          headers: {
            "Content-Type": "application/octet-stream",
            ...workspaceHeaders(prefix.split("/").filter(Boolean).at(-1)),
          },
          body: buffer as Uint8Array<ArrayBuffer>,
        });
        if (!response.ok) {
          throw new Error(`storage: ${response.status}`);
        }
        savedFiles.push(id);
      } catch (error: any) {
        erroredFiles.push(id);
      }
    }),
  );

  return { savedFiles, erroredFiles };
};

export const saveToFirebase = async (
  portal: Portal,
  elements: readonly SyncableExcalidrawElement[],
  appState: AppState,
) => {
  const { roomId, roomKey, socket } = portal;
  if (
    // bail if no room exists as there's nothing we can do at this point
    !roomId ||
    !roomKey ||
    !socket ||
    isSavedToFirebase(portal, elements)
  ) {
    return null;
  }

  // optimistic write: re-read and reconcile if someone saved in between
  for (let attempt = 0; attempt < 4; attempt++) {
    const confirmed = attempt === 0 ? confirmedScenes.get(socket) : undefined;
    const cached = confirmed?.roomId === roomId ? confirmed : undefined;
    const prevStoredScene = cached?.scene ?? (await fetchStoredScene(roomId));
    let toStore = elements;
    if (prevStoredScene) {
      const prevStoredElements =
        cached?.elements.map((element) => ({ ...element })) ??
        getSyncableElements(
          restoreElements(
            await decryptStoredScene(prevStoredScene, roomKey),
            null,
          ),
        );
      toStore = getSyncableElements(
        reconcileElements(
          elements,
          prevStoredElements as OrderedExcalidrawElement[] as RemoteExcalidrawElement[],
          appState,
        ),
      );
    }
    const storedScene = await createStoredScene(toStore, roomKey);
    const response = await fetch(
      `${storagePath("scenes", roomId)}?rev=${prevStoredScene?.rev ?? 0}`,
      {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          ...workspaceHeaders(roomId),
        },
        body: JSON.stringify(storedScene),
      },
    );
    if (response.status === 409) {
      continue;
    }
    if (!response.ok) {
      throw new Error(`storage: ${response.status}`);
    }

    const confirmation = await response.json();
    if (Number.isSafeInteger(confirmation.rev)) {
      confirmedScenes.set(socket, {
        roomId,
        scene: { ...storedScene, rev: confirmation.rev },
        elements: toStore.map((element) => ({ ...element })),
      });
    }
    FirebaseSceneVersionCache.set(socket, toStore);
    return {
      remoteElements:
        toStore.length === elements.length &&
        toStore.every((element, index) => element === elements[index])
          ? null
          : toBrandedType<readonly RemoteExcalidrawElement[]>(toStore),
    };
  }
  throw new Error("storage: too many concurrent saves");
};

export const loadFromFirebase = async (
  roomId: string,
  roomKey: string,
  socket: Socket | null,
): Promise<readonly SyncableExcalidrawElement[] | null> => {
  const storedScene = await fetchStoredScene(roomId);
  if (!storedScene) {
    return null;
  }
  const elements = getSyncableElements(
    restoreElements(await decryptStoredScene(storedScene, roomKey), null, {
      deleteInvisibleElements: true,
    }),
  );

  if (socket) {
    confirmedScenes.set(socket, {
      roomId,
      scene: storedScene,
      elements: elements.map((element) => ({ ...element })),
    });
    FirebaseSceneVersionCache.set(socket, elements);
  }

  return elements;
};

export const loadFilesFromFirebase = async (
  prefix: string,
  decryptionKey: string,
  filesIds: readonly FileId[],
) => {
  const loadedFiles: BinaryFileData[] = [];
  const erroredFiles = new Map<FileId, true>();

  await Promise.all(
    [...new Set(filesIds)].map(async (id) => {
      try {
        const response = await fetch(storagePath("files", prefix, id));
        if (response.status < 400) {
          const arrayBuffer = await response.arrayBuffer();

          const { data, metadata } = await decompressData<BinaryFileMetadata>(
            new Uint8Array(arrayBuffer),
            {
              decryptionKey,
            },
          );

          const dataURL = new TextDecoder().decode(data) as DataURL;

          loadedFiles.push({
            mimeType: metadata.mimeType || MIME_TYPES.binary,
            id,
            dataURL,
            created: metadata?.created || Date.now(),
            lastRetrieved: metadata?.created || Date.now(),
          });
        } else {
          erroredFiles.set(id, true);
        }
      } catch (error: any) {
        erroredFiles.set(id, true);
        console.error(error);
      }
    }),
  );

  return { loadedFiles, erroredFiles };
};
