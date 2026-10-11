import { runRemoteAgentStdio } from '../../src/remote/stdio';

void runRemoteAgentStdio({ workspaceRoot: process.argv[2], heartbeatMs: 30 }).then(code => { process.exitCode = code; });
