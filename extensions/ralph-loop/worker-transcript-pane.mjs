// The private socket supplies terminal-safe text from one worker. Let Zellij
// handle wrapping and scrollback; never clear the screen or accept commands.
import { connect } from 'node:net';

const socket = connect(process.argv[2]);
socket.pipe(process.stdout, { end: false });
socket.on('error', () => { process.exitCode = 1; });
