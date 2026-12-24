/**
 * `--timeout` on Node: the command run in a worker thread, watched from here.
 *
 * libfaust compiles synchronously: while it does, no timer of its own thread
 * fires. Nor can a worker hold the timer for the main thread, since
 * `process.exit` in a worker ends the worker only. So the command moves to a
 * worker (`worker.ts`) and this thread, free, writes its output, holds the
 * timer and ends the worker when a compilation is over its limit: V8
 * interrupts WebAssembly wherever it is.
 */

import { Worker } from 'node:worker_threads';

/** What the worker is given. */
export interface WorkerData {
    argv: string[];
    /** The number of the compilation under way, `NONE` or `EXPIRED`. */
    watched: Int32Array;
}

/** What the worker says, in order. */
export type Message =
    | { kind: 'stdout' | 'stderr'; line: string }
    | { kind: 'watch'; id: number; seconds: number; report: string }
    | { kind: 'compiled' }
    | { kind: 'status'; status: number };

export const NONE = 0;
export const EXPIRED = -1;

/** The longest delay `setTimeout` takes; it reads a longer one as 1 ms. */
const LONGEST_DELAY = 2 ** 31 - 1;

/** Runs the command in a worker; returns its exit status, 1 when a compilation ran out of time. */
export function runWatched(argv: string[], stdout: (line: string) => void, stderr: (line: string) => void): Promise<number> {
    const watched = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    const workerData: WorkerData = { argv, watched };
    const worker = new Worker(new URL('./worker.js', import.meta.url), { workerData });
    return new Promise((resolve, reject) => {
        let timer: NodeJS.Timeout | undefined;
        const watch = (id: number, deadline: number, report: string) => {
            const left = deadline - performance.now();
            if (left > 0) {
                timer = setTimeout(watch, Math.min(left, LONGEST_DELAY), id, deadline, report);
                return;
            }
            // compiled meanwhile, and the message that says so is on its way
            if (Atomics.compareExchange(watched, 0, id, EXPIRED) !== id) return;
            stderr(report);
            worker.terminate().then(() => resolve(1), reject);
        };
        worker.on('message', (message: Message) => {
            switch (message.kind) {
                case 'stdout':
                    stdout(message.line);
                    break;
                case 'stderr':
                    stderr(message.line);
                    break;
                case 'watch':
                    watch(message.id, performance.now() + message.seconds * 1000, message.report);
                    break;
                case 'compiled':
                    clearTimeout(timer);
                    break;
                case 'status':
                    resolve(message.status);
                    break;
            }
        });
        worker.on('error', (error) => {
            clearTimeout(timer);
            reject(error);
        });
    });
}
