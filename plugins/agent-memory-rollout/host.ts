import { execFile } from 'node:child_process';
import { experimental_defineHostEntry } from '@get-bb/plugin-sdk/host';
import { hostContract } from './contract.ts';
import defaults from './defaults-source.ts';

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    async run({ apply }, { signal }) {
      // BB invokes this entry as the execution account. Inherit its HOME and
      // CLI profile variables, without reading any other user's profile.
      const windows = process.platform === 'win32';
      return await new Promise(resolve => {
        execFile(windows ? 'py' : 'python3', [
          ...(windows ? ['-3'] : []), '-X', 'utf8', '-c', defaults, apply ? '--apply' : '--check',
        ], { signal, timeout: 45_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
          const code = error ? (typeof error.code === 'number' ? error.code : 2) : 0;
          const output = [stdout.trim(), stderr.trim(), typeof error?.code === 'string' ? error.code : '']
            .filter(Boolean).join('\n');
          resolve({ code, output });
        });
      });
    },
  },
});
