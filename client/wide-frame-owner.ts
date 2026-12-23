export type WideFrameOwnerCandidate = {
  id: number | symbol;
  root: { clientWidth: number; clientHeight: number } | null;
  hostId?: string | null;
  chat?: { lease: symbol; agentId: string };
};

type RegisteredWideFrameOwner = WideFrameOwnerCandidate & {
  setActive(active: boolean): void;
};

type WideFrameRoot = NonNullable<WideFrameOwnerCandidate["root"]>;
type RootWatch = {
  owners: Set<number | symbol>;
  observer: { disconnect(): void } | null;
};

type WideFrameOwnerRegistry = {
  owners: RegisteredWideFrameOwner[];
  activeOwnerId: number | symbol | null;
  rootWatches: Map<WideFrameRoot, RootWatch>;
};

type WideFrameOwnerHost = {
  [key: symbol]: unknown;
  location?: { href?: string };
  ResizeObserver?: new (callback: () => void) => {
    observe(target: object): void;
    disconnect(): void;
  };
};

const OWNER_REGISTRY = Symbol.for("paseo.inline-review.wide-frame-owners.v1");

function ownerRegistry(host: WideFrameOwnerHost): WideFrameOwnerRegistry {
  const existing = host[OWNER_REGISTRY] as WideFrameOwnerRegistry | undefined;
  if (existing?.owners instanceof Array) {
    existing.rootWatches ??= new Map();
    return existing;
  }
  const created: WideFrameOwnerRegistry = {
    owners: [],
    activeOwnerId: null,
    rootWatches: new Map(),
  };
  host[OWNER_REGISTRY] = created;
  return created;
}

/**
 * Hands ownership to the newest candidate on the visible timeline. Paseo can
 * reuse one timeline root while switching hosts, leaving the previous bundle's
 * candidate connected and measurable. Keeping that candidate merely because
 * its shared root is still visible prevents the newly selected host from ever
 * configuring the runtime. Within one mounted chat, keep its existing
 * controller so a new reply doesn't replace focused attachment controls.
 */
export function selectVisibleWideFrameOwner(
  owners: readonly WideFrameOwnerCandidate[],
  currentOwnerId: number | symbol | null,
  selectedHostId?: string | null,
): number | symbol | null {
  for (let index = owners.length - 1; index >= 0; index -= 1) {
    const owner = owners[index];
    // A connected root may have been reused before this daemon's plugin
    // mounted. Leave it unclaimed until the selected installation is ready.
    if (selectedHostId && owner.hostId !== selectedHostId) continue;
    if (owner.root && owner.root.clientWidth > 0 && owner.root.clientHeight > 0) {
      if (owner.chat && currentOwnerId !== null && currentOwnerId !== owner.id) {
        const current = owners.find(candidate => candidate.id === currentOwnerId);
        if (current?.root === owner.root && current.hostId === owner.hostId &&
            current.chat?.lease === owner.chat.lease && current.chat.agentId === owner.chat.agentId) {
          return currentOwnerId;
        }
      }
      return owner.id;
    }
  }
  return null;
}

function selectedHostId(host: WideFrameOwnerHost): string | null {
  const match = host.location?.href?.match(/^[^?#]*?\/h\/([^/?#]+)/);
  if (!match) return null;
  try { return decodeURIComponent(match[1]); }
  catch { return match[1]; }
}

function reconcileWideFrameOwners(
  state: WideFrameOwnerRegistry,
  host: WideFrameOwnerHost,
  reapplyCurrent = false,
): void {
  const nextOwnerId = selectVisibleWideFrameOwner(
    state.owners,
    state.activeOwnerId,
    selectedHostId(host),
  );
  if (nextOwnerId === state.activeOwnerId) {
    if (reapplyCurrent) {
      state.owners.find((owner) => owner.id === nextOwnerId)?.setActive(true);
    }
    return;
  }
  state.owners.find((owner) => owner.id === state.activeOwnerId)?.setActive(false);
  state.activeOwnerId = nextOwnerId;
  state.owners.find((owner) => owner.id === state.activeOwnerId)?.setActive(true);
}

function retainRootWatch(
  state: WideFrameOwnerRegistry,
  host: WideFrameOwnerHost,
  owner: RegisteredWideFrameOwner,
): () => void {
  const root = owner.root;
  if (!root) return () => {};
  let watch = state.rootWatches.get(root);
  if (!watch) {
    const observer = host.ResizeObserver
      ? new host.ResizeObserver(() => reconcileWideFrameOwners(ownerRegistry(host), host))
      : null;
    observer?.observe(root);
    watch = { owners: new Set(), observer };
    state.rootWatches.set(root, watch);
  }
  watch.owners.add(owner.id);
  return () => {
    const current = ownerRegistry(host);
    const currentWatch = current.rootWatches.get(root);
    if (!currentWatch) return;
    currentWatch.owners.delete(owner.id);
    if (currentWatch.owners.size > 0) return;
    currentWatch.observer?.disconnect();
    current.rootWatches.delete(root);
  };
}

/**
 * Registers an owner in a cross-bundle registry. Every connected daemon can
 * load its own copy of this module into the same Paseo window, so module-local
 * arrays cannot arbitrate which mounted timeline owns the shared DOM runtime.
 */
export function registerWideFrameOwner(
  root: WideFrameOwnerCandidate["root"],
  hostId: string,
  setActive: (active: boolean) => void,
  host = globalThis as unknown as WideFrameOwnerHost,
  chat?: WideFrameOwnerCandidate["chat"],
): {
  id: symbol;
  setRoot(root: WideFrameOwnerCandidate["root"]): void;
  reconcile(): void;
  release(): void;
} {
  const state = ownerRegistry(host);
  const owner: RegisteredWideFrameOwner = {
    id: Symbol("inline-review-wide-frame-candidate"),
    root,
    hostId,
    chat,
    setActive,
  };
  state.owners.push(owner);
  let releaseRootWatch = retainRootWatch(state, host, owner);
  reconcileWideFrameOwners(state, host);
  let live = true;
  return {
    id: owner.id as symbol,
    setRoot: (root) => {
      if (!live) return;
      if (owner.root !== root) {
        releaseRootWatch();
        owner.root = root;
        releaseRootWatch = retainRootWatch(ownerRegistry(host), host, owner);
      }
      // A ref can attach after this candidate was registered. Reapply even
      // when it was already elected so its lease can bind to the new root.
      reconcileWideFrameOwners(ownerRegistry(host), host, true);
    },
    reconcile: () => reconcileWideFrameOwners(ownerRegistry(host), host, true),
    release: () => {
      if (!live) return;
      live = false;
      releaseRootWatch();
      const current = ownerRegistry(host);
      const index = current.owners.findIndex((candidate) => candidate.id === owner.id);
      if (index >= 0) current.owners.splice(index, 1);
      if (current.activeOwnerId === owner.id) current.activeOwnerId = null;
      reconcileWideFrameOwners(current, host);
    },
  };
}
