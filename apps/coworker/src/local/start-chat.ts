/**
 * The chat service's entry file under Docker Compose (NIC-1929): `node dist/local/start-chat.js`.
 * It starts the service whatever path it is run by.
 */
import { startChatService } from "./chat-main.js";
import { failedStart, stopOnSignals, withConfigFile } from "./entry.js";

try {
  const service = startChatService(await withConfigFile(process.env));
  stopOnSignals(service.stop, "chat service");
} catch (error) {
  failedStart("chat service", error);
}
