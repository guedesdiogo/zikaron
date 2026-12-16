// The test's point-in-time recovery (#98): Cloudflare's runs only on Cloudflare. Module state, shared
// with the vaults, which the pool runs in the tests' isolate. Bookmarks are `b-<13-digit ms>`, so
// they compare in time order.
import type { RecoveryDoor } from "../src/recovery.ts";

export const door = {
  /** The bookmarks `restoreOnNextStart` armed, in order. */
  restores: [] as string[],
  restarts: 0,
  refuseTime: false,
  refuseRestore: false,
  failBookmark: false,
};

export const bookmarkAt = (at: number) => `b-${String(at).padStart(13, "0")}`;

/** A new door for each test: nothing armed, nothing refused. */
export function resetDoor(): void {
  door.restores = [];
  door.restarts = 0;
  door.refuseTime = false;
  door.refuseRestore = false;
  door.failBookmark = false;
}

export function testDoor(ctx: DurableObjectState): RecoveryDoor {
  return {
    async currentBookmark() {
      if (door.failBookmark) throw new Error("the test door fails the bookmark");
      return bookmarkAt(Date.now());
    },
    async bookmarkForTime(at) {
      if (door.refuseTime) throw new Error("the test door refuses the moment");
      return bookmarkAt(at);
    },
    async restoreOnNextStart(bookmark) {
      if (door.refuseRestore) throw new Error("the test door refuses the restore");
      door.restores.push(bookmark);
      return bookmarkAt(Date.now());
    },
    restart() {
      door.restarts += 1;
      ctx.abort();
    },
  };
}
