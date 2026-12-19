/**
 * Limit Queue
 * The first element will be removed when the length or total byte size exceeds the limit.
 */
export class LimitQueue<T> extends Array<T> {
    __limit: number;
    __maxBytes?: number;
    __byteLength?: (item: T) => number;
    __totalBytes = 0;
    __onExceed?: (item: T | undefined) => void;

    constructor(limit: number, maxBytes?: number, byteLength?: (item: T) => number) {
        super();
        this.__limit = limit;
        this.__maxBytes = maxBytes;
        this.__byteLength = byteLength;
    }

    pushItem(value: T) {
        super.push(value);
        if (this.__byteLength) {
            this.__totalBytes += this.__byteLength(value);
        }

        while (
            this.length > this.__limit ||
            (this.__maxBytes !== undefined &&
                this.__totalBytes > this.__maxBytes &&
                this.length > 1)
        ) {
            const item = this.shift();
            if (item !== undefined && this.__byteLength) {
                this.__totalBytes -= this.__byteLength(item);
            }
            if (this.__onExceed) {
                this.__onExceed(item);
            }
        }
    }
}
