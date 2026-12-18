import { basename } from "node:path/posix";
import { shq } from "../util/shell.ts";

const tar = 'tar --format=gnu --no-recursion --null -T "$d/list"';

export function measureHomeArchive(homeDir: string, homeTarPath: string, paths: string[]) {
  const prunePaths = homeTarPath.startsWith(`${homeDir}/`) ? [...paths, `./${basename(homeTarPath)}*`] : paths;
  const prune = prunePaths.length ? `\\( ${prunePaths.map((p) => `-path ${shq(p)}`).join(" -o ")} \\) -prune -o ` : "";
  return `mkdir "$d"
cd ${shq(homeDir)}
find . ${prune}\\( -type d ! -readable -prune \\) -o -print0 > "$d/list"
LC_ALL=C ${tar} --totals -cf /dev/null 2>&1 | awk '$1=="Total" {print $4; next} {print > "/dev/stderr"}'`;
}

export function uploadHomeArchive(homeDir: string, partBytes: number, partMs: number, proxy: boolean) {
  const filter = `set -e
cat > "$d/home.tar.part"
IFS= read -r url <&3 || { echo "Archive grew past the signed part count at $FILE" >&2; exit 1; }
status=$(printf 'url = "%s"\\n' "$url" | curl -q --fail-with-body -sS ${proxy ? '-K "$d/config"' : ""} -K - --max-time ${Math.ceil(partMs / 1000)} -T "$d/home.tar.part" -D "$d/headers" -o "$d/response" -w 'HTTP %{http_code}, CONNECT %{http_connect}') || {
  printf 'S3 part %s failed (curl exit %s%s)\\n' "$FILE" "$?" "\${status:+, $status}" >&2
  [ -s "$d/response" ] && awk -F '[<>]' '{for(i=1;i<NF;i++)if($i=="Code" || $i=="RequestId")print $i,$(i+1)}' "$d/response" >&2
  exit 1
}
LC_ALL=C awk 'tolower($1)=="etag:" {tag=$2} END{if(!tag){print "S3 part " ENVIRON["FILE"] " missing ETag" > "/dev/stderr";exit 1} print tag}' "$d/headers" >> "$d/tags"`;
  return `cd ${shq(homeDir)}
export d
exec 3< "$d/urls"
splitter=$(command -v gnusplit || command -v split)
${tar} -cf - | "$splitter" -b ${partBytes} --numeric-suffixes=1 -a 5 --filter=${shq(filter)} - ''`;
}

export function archiveReceipts(data: Uint8Array | null, count: number): string[] {
  const tags = Buffer.from(data ?? [])
    .toString()
    .trim()
    .split("\n")
    .map((tag) => tag.trim());
  if (tags.length !== count || tags.some((tag) => !tag.startsWith('"') || !tag.endsWith('"')))
    throw new Error(`invalid snapshot ETags (expected ${count} parts, received ${tags.length})`);
  return tags;
}

export function extractHomeArchive(homeDir: string, stallMs: number, totalMs: number) {
  return `cd ${shq(homeDir)}
exec 3>&1
curl -q -fsS -K "$d/config" --speed-limit 1 --speed-time ${Math.ceil(stallMs / 1000)} --max-time ${Math.ceil(totalMs / 1000)} -o /proc/self/fd/4 -w '%{size_download}' 4>&1 >&3 | { umask "$home_mask"; tar -xBf -; cat >/dev/null; }`;
}
