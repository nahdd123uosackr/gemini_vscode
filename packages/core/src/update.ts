export const GITHUB_REPOSITORY = "nahdd123uosackr/gemini_vscode";
export const GITHUB_RELEASES_URL = `https://github.com/${GITHUB_REPOSITORY}/releases`;
export const GITHUB_RELEASE_DOWNLOAD_BASE = `https://github.com/${GITHUB_REPOSITORY}/releases/download`;
export const GITHUB_LATEST_RELEASE_API = `https://api.github.com/repos/${GITHUB_REPOSITORY}/releases/latest`;
export const VSCODE_VSIX_ASSET = "gemini-web-vscode.vsix";
export const CHROME_ZIP_ASSET = "gemini-web-chrome.zip";

export interface GitHubReleaseAsset {
  name: string;
  downloadUrl: string;
  size?: number;
}

export interface GitHubRelease {
  tag: string;
  version: string;
  name: string;
  htmlUrl: string;
  publishedAt?: string;
  assets: GitHubReleaseAsset[];
}

const VERSION_PATTERN = /^v?(\d+(?:\.\d+){1,3})$/i;

/** Normalize a release tag or extension version to dotted numeric form. */
export function normalizeVersion(value: string): string | null {
  const match = VERSION_PATTERN.exec(value.trim());
  return match ? match[1] : null;
}

function versionParts(value: string): number[] | null {
  const normalized = normalizeVersion(value);
  if (!normalized) return null;
  return normalized.split(".").map((part) => Number(part));
}

/** Compare two dotted numeric versions: negative if a < b, 0 if equal, positive if a > b. */
export function compareVersions(a: string, b: string): number {
  const left = versionParts(a);
  const right = versionParts(b);
  if (!left || !right) return 0;
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function isNewerVersion(candidate: string, current: string): boolean {
  return compareVersions(candidate, current) > 0;
}

/** Parse the subset of the GitHub "latest release" payload the extensions need. */
export function parseLatestRelease(payload: unknown): GitHubRelease | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const record = payload as Record<string, unknown>;
  const tag = typeof record.tag_name === "string" ? record.tag_name.trim() : "";
  const version = normalizeVersion(tag);
  if (!version) return null;
  const assets: GitHubReleaseAsset[] = [];
  if (Array.isArray(record.assets)) {
    for (const item of record.assets) {
      if (!item || typeof item !== "object") continue;
      const asset = item as Record<string, unknown>;
      if (typeof asset.name !== "string" || typeof asset.browser_download_url !== "string") {
        continue;
      }
      assets.push({
        name: asset.name,
        downloadUrl: asset.browser_download_url,
        size: typeof asset.size === "number" ? asset.size : undefined,
      });
    }
  }
  return {
    tag,
    version,
    name: typeof record.name === "string" ? record.name : tag,
    htmlUrl:
      typeof record.html_url === "string"
        ? record.html_url
        : `${GITHUB_RELEASES_URL}/tag/${encodeURIComponent(tag)}`,
    publishedAt: typeof record.published_at === "string" ? record.published_at : undefined,
    assets,
  };
}

/** Resolve an asset URL from a release, falling back to the standard release download path. */
export function releaseAssetUrl(release: GitHubRelease, assetName: string): string | null {
  const asset = release.assets.find((item) => item.name === assetName);
  if (asset?.downloadUrl) return asset.downloadUrl;
  if (!release.tag) return null;
  return `${GITHUB_RELEASE_DOWNLOAD_BASE}/${encodeURIComponent(release.tag)}/${encodeURIComponent(assetName)}`;
}
