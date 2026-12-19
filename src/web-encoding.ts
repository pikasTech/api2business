// Choose only encodings we can serve. Honour explicit weights and exclusions.
// When the browser accepts both equally prefer the smaller representation.
export function webEncoding(value: string | undefined) {
  if (!value) return null;
  const weights = new Map<string, number>();
  for (const token of value.toLowerCase().split(",")) {
    const [encoding, ...parameters] = token.trim().split(";").map(s => s.trim());
    if (!encoding || !["br", "gzip", "*", "identity"].includes(encoding)) continue;
    const param = parameters.find(p => /^q\s*=/u.test(p));
    const q = param ? Number(param.slice(param.indexOf("=") + 1)) : 1;
    weights.set(encoding, q >= 0 && q <= 1 ? q : 0);
  }
  const gzip = weights.get("gzip") ?? weights.get("*") ?? 0;
  const br = weights.get("br") ?? weights.get("*") ?? 0;
  if (Math.max(gzip, br) < (weights.get("identity") ?? 0)) return null;
  if (br > 0 && br >= gzip && (weights.has("br") || !gzip)) return "br";
  return gzip > 0 ? "gzip" : null;
}
