import { execFile } from 'child_process';
import { promisify } from 'util';
const run = promisify(execFile);
const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const url = `file://${process.cwd()}/.devtools/feature-sheet.html`;
const { stdout } = await run(chrome, [
  '--headless=new','--disable-gpu','--no-sandbox','--hide-scrollbars',
  '--force-device-scale-factor=2','--window-size=1240,900',
  '--dump-dom', url
], { maxBuffer: 40*1024*1024 });
const m = stdout.match(/data-h="(\d+)"/);
console.log('DOM len', stdout.length);
