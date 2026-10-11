import { runRemoteCommandProxy } from '../../src/remote/linkProxy';

void runRemoteCommandProxy({ configFile: process.argv[2]!, peerId: process.argv[3]!, storeRoot: process.argv[4]! })
  .then(code => { process.exitCode = code; }, error => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
