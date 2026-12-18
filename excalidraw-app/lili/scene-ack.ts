// A sum of versions can match two different scenes. Keep the identity and
// revision of every element the server actually acknowledged, in scene order.
type Revision = {
  id: string;
  version: number;
  versionNonce: number;
  isDeleted: boolean;
  index?: string | null;
};

export const copySceneAck = (elements: readonly Revision[]): Revision[] =>
  elements.map(({ id, version, versionNonce, isDeleted, index }) => ({
    id,
    version,
    versionNonce,
    isDeleted,
    index,
  }));

export const matchesSceneAck = (
  acknowledged: readonly Revision[] | undefined,
  elements: readonly Revision[],
): boolean =>
  !!acknowledged &&
  acknowledged.length === elements.length &&
  elements.every((element, position) => {
    const saved = acknowledged[position];
    return (
      saved.id === element.id &&
      saved.version === element.version &&
      saved.versionNonce === element.versionNonce &&
      saved.isDeleted === element.isDeleted &&
      saved.index === element.index
    );
  });
