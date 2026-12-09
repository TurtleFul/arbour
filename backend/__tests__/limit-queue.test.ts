import { describe, expect, test } from "bun:test";
import { LimitQueue } from "../utils/limit-queue";

describe("LimitQueue", () => {
    test("keeps items while under the limit", () => {
        const q = new LimitQueue<number>(3);
        q.pushItem(1);
        q.pushItem(2);
        expect([ ...q ]).toEqual([ 1, 2 ]);
        expect(q.length).toBe(2);
    });

    test("evicts the oldest item once the limit is exceeded", () => {
        const q = new LimitQueue<number>(3);
        q.pushItem(1);
        q.pushItem(2);
        q.pushItem(3);
        q.pushItem(4);
        expect([ ...q ]).toEqual([ 2, 3, 4 ]);
        expect(q.length).toBe(3);
    });

    test("keeps evicting as more items are pushed", () => {
        const q = new LimitQueue<number>(2);
        for (const n of [ 1, 2, 3, 4, 5 ]) {
            q.pushItem(n);
        }
        expect([ ...q ]).toEqual([ 4, 5 ]);
    });

    test("calls onExceed with the evicted item", () => {
        const q = new LimitQueue<string>(1);
        const evicted: (string | undefined)[] = [];
        q.__onExceed = (item) => evicted.push(item);
        q.pushItem("a");
        q.pushItem("b");
        q.pushItem("c");
        expect(evicted).toEqual([ "a", "b" ]);
        expect([ ...q ]).toEqual([ "c" ]);
    });

    test("does not call onExceed while under the limit", () => {
        const q = new LimitQueue<number>(5);
        let calls = 0;
        q.__onExceed = () => calls++;
        q.pushItem(1);
        q.pushItem(2);
        expect(calls).toBe(0);
    });

    test("evicts oldest items when total byte size exceeds maxBytes", () => {
        const q = new LimitQueue<string>(100, 10, (s) => Buffer.byteLength(s, "utf8"));
        q.pushItem("aaaa"); // 4
        q.pushItem("bbbb"); // 8
        q.pushItem("cccc"); // 12 -> evicts "aaaa", leaves 8
        expect([ ...q ]).toEqual([ "bbbb", "cccc" ]);

        // Single oversized chunk still stays as the sole entry (length > 1 guard)
        q.pushItem("0123456789012345");
        expect([ ...q ]).toEqual([ "0123456789012345" ]);
    });
});
