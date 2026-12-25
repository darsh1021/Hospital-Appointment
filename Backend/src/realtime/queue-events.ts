import { EventEmitter } from "node:events";

/**
 * In-process notice board for queue changes. The queue service announces every change here
 * ("token #14 called", "session paused"…); the realtime layer (socket.io, next module) listens
 * and pushes the new state to doctors' tablets, the reception screen and patients' phones.
 * Keeping it an event means the queue logic doesn't depend on sockets at all.
 *
 * With several servers this becomes a Redis pub/sub channel; the emit / on calls stay the same.
 */
export type QueueChange = {
    clinicId: string;
    sessionId: string;
    action:
        | "BOOKED"
        | "CANCELLED"
        | "CHECKED_IN"
        | "STARTED"
        | "CALLED"
        | "COMPLETED"
        | "SKIPPED"
        | "RECALLED"
        | "PAUSED"
        | "RESUMED"
        | "CLOSED";
    tokenId?: string | null;
    at: Date;
};

class QueueEvents extends EventEmitter {
    publish(change: QueueChange) {
        this.emit("change", change);
    }
    onChange(listener: (change: QueueChange) => void) {
        this.on("change", listener);
        return () => this.off("change", listener);
    }
}

export const queueEvents = new QueueEvents();
queueEvents.setMaxListeners(50);
