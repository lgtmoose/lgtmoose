/**
 * The worker service's entry file under Docker Compose (NIC-1929): `node dist/local/start-worker.js`.
 * It starts the service whatever path it is run by.
 */
import { failedStart, stopOnSignals, withConfigFile } from "./entry.js";
import { startWorkerService } from "./worker-main.js";

try {
  const service = await startWorkerService(await withConfigFile(process.env));
  stopOnSignals(() => service.stop(), "worker service");
} catch (error) {
  failedStart("worker service", error);
}
