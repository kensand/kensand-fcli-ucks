// probe: a zero-dependency uck with no test/ directory, added to main's tree
export function register(ctx) {
  return { name: "probe", desc: "probe uck", run: () => 0 };
}
