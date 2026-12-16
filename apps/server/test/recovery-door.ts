// The test's point-in-time recovery (#98): Cloudflare's runs only on Cloudflare. Module state, shared
// with the vaults, which the pool runs in the tests' isolate. Bookmarks are `b-<13-digit ms>`, so
// they compare in time order.
import type { RecoveryDoor } from "../src/recovery.ts";

export const door = {
  /** Every call that reached the door, by name, in order. */
  calls: [] as string[],
  /** The bookmarks `restoreOnNextStart` armed, in order. */
  restores: [] as string[],
  /** While set, `bookmarkForTime` tells it entered and waits for the test to let it go. */
  hold: null as { entered: () => void; wait: Promise<void> } | null,
  restarts: 0,
  refuseTime: false,
  refuseRestore: false,
  failBookmark: false,
};

export const bookmarkAt = (at: number) => `b-${String(at).padStart(13, "0")}`;

/** A new door for each test: nothing armed, nothing refused. */
export function resetDoor(): void {
  door.calls = [];
  door.hold = null;
  door.restores = [];
  door.restarts = 0;
  door.refuseTime = false;
  door.refuseRestore = false;
  door.failBookmark = false;
}

/** Holds the next `bookmarkForTime`: `entered` resolves once it waits, and `release` lets it go. */
export function holdDoor(): { entered: Promise<void>; release: () => void } {
  let entered = () => {};
  let release = () => {};
  const inside = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  door.hold = { entered, wait };
  return { entered: inside, release };
}

export function testDoor(ctx: DurableObjectState): RecoveryDoor {
  return {
    async currentBookmark() {
      if (door.failBookmark) throw new Error("the test door fails the bookmark");
      return bookmarkAt(Date.now());
    },
    async bookmarkForTime(at) {
      door.calls.push("bookmarkForTime");
      const hold = door.hold;
      if (hold !== null) {
        door.hold = null;
        hold.entered();
        await hold.wait;
      }
      if (door.refuseTime) throw new Error("the test door refuses the moment");
      return bookmarkAt(at);
    },
    async restoreOnNextStart(bookmark) {
      door.calls.push("restoreOnNextStart");
      if (door.refuseRestore) throw new Error("the test door refuses the restore");
      door.restores.push(bookmark);
      return bookmarkAt(Date.now());
    },
    restart() {
      door.calls.push("restart");
      door.restarts += 1;
      ctx.abort();
    },
  };
}
