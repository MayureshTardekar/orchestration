// Tiny CLI used by tests to exercise process spawning without real agents.
const args = process.argv.slice(2);

if (args.includes('--version')) {
  console.log('echo-cli 1.2.3');
  process.exit(0);
} else if (args.includes('--exit3')) {
  console.error('boom from echo-cli');
  process.exit(3);
} else if (args.includes('--sleep')) {
  setTimeout(() => {
    console.log('finished sleeping');
  }, 60000);
} else if (args.includes('--stdin')) {
  let data = '';
  process.stdin.on('data', (chunk) => {
    data += chunk.toString('utf8');
  });
  process.stdin.on('end', () => {
    console.log(JSON.stringify({ args, stdin: data.trim() }));
  });
} else {
  console.log(JSON.stringify({ args }));
}
