/** The worker thread of `--timeout`: runs the command, and says what it compiles (`timeout.ts`). */

import { parentPort, workerData } from 'node:worker_threads';

import { runCli } from '../cli.js';
import { createNodeCompiler, nodeIO } from './index.js';
import { NONE, type Message, type WorkerData } from './timeout.js';

const { argv, watched } = workerData as WorkerData;
const say = (message: Message) => parentPort!.postMessage(message);

let compilations = 0;
const status = await runCli(argv, await createNodeCompiler(), {
    ...nodeIO(),
    stdout: (line) => say({ kind: 'stdout', line }),
    stderr: (line) => say({ kind: 'stderr', line }),
    watchCompilation: (seconds, report) => {
        const id = ++compilations;
        Atomics.store(watched, 0, id);
        say({ kind: 'watch', id, seconds, report });
        return () => {
            // expired as it ended: the run is over, nothing more may be written
            if (Atomics.compareExchange(watched, 0, id, NONE) !== id) Atomics.wait(watched, 0, Atomics.load(watched, 0));
            say({ kind: 'compiled' });
        };
    },
});
say({ kind: 'status', status });
