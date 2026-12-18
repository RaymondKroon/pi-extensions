// Standalone Zellij viewer; no Pi runtime, model access or worker controls.
import { connect } from 'node:net';
import { createInterface } from 'node:readline';

const socket = connect(process.argv[2]);
const out = process.stdout;
let frame;
function render() {
	if (!frame) return;
	const height = out.rows || 24;
	const lines = [frame.header, ''];
	if (!frame.rows.length) lines.push('Waiting for workers…');
	for (const row of frame.rows) {
		if (lines.length + row.length >= height) {
			lines.push('More in /ralph workers');
			break;
		}
		lines.push(...row, '');
	}
	// Address rows explicitly and disable wrapping while drawing: wide glyphs
	// cannot push later workers off the bottom of the terminal.
	out.write('\x1b[?7l\x1b[2J' + lines.slice(0, height).map((text, i) =>
		`\x1b[${i + 1};1H${i % 5 === 2 || !i ? '\x1b[1;36m' : ''}${text.replace(/[\p{Cc}\p{Cf}]/gu, ' ')}\x1b[0m`
	).join('') + '\x1b[?7h');
}
createInterface({ input: socket }).on('line', line => {
	frame = JSON.parse(line);
	render();
});
out.on('resize', render);
socket.on('error', () => { process.exitCode = 1; });
