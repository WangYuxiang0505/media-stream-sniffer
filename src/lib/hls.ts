import { Parser } from 'm3u8-parser';
import { resolveAgainst } from './urls';

export interface ByteRange {
  /** 含该字节。缺省表示播放列表没写偏移，要接在同 URL 的上一个区间后面。 */
  offset?: number;
  length: number;
}

export interface VariantStream {
  url: string;
  bandwidth: number;
  codecs?: string;
  audioGroupId?: string;
  resolution?: { width: number; height: number };
}

export interface AudioRendition {
  url: string;
  groupId: string;
  name: string;
  language?: string;
  default: boolean;
}

export interface ResolvedSegment {
  url: string;
  duration: number;
  range?: ByteRange;
  /** 该分片对应的 EXT-X-MAP。同一条点播列表通常全程共用一个。 */
  mapUrl?: string;
  mapRange?: ByteRange;
}

export interface PlaylistSecurity {
  drm: boolean;
  aes128: boolean;
  /** 命中的标签或方法，给 CLI 和弹窗看，不包含密钥内容。 */
  hints: string[];
}

export interface ParsedPlaylist {
  kind: 'master' | 'media';
  url: string;
  variants: VariantStream[];
  audio: AudioRendition[];
  segments: ResolvedSegment[];
  endList: boolean;
  independentSegments: boolean;
  targetDuration?: number;
  security: PlaylistSecurity;
  warnings: string[];
}

export interface PlannedPiece {
  url: string;
  range?: ByteRange;
}

export interface SegmentPlan {
  /** 只有一个初始化段时才能把后续 m4s 当成同一条 fMP4。 */
  init: PlannedPiece | null;
  segments: PlannedPiece[];
  initChanged: boolean;
  warnings: string[];
}

export interface MasterSelection {
  variant: VariantStream;
  /** 有独立 URI 的音轨。没有 URI 表示音视频已经复用在视频分片里。 */
  audio?: AudioRendition;
  note: string;
}

const DRM_LINE =
  /SAMPLE-AES|COM\.APPLE\.STREAMINGKEYDELIVERY|COM\.MICROSOFT\.PLAYREADY|COM\.WIDEVINE|SKD:\/\/|EDEF8BA9-79D6-4ACE-A3C8-27DCD51D21ED|9A04F079-9840-4286-AB92-E65BE0885F95|94CE86FB-07FF-4F43-ADB8-93D2FA968CA2/;

/**
 * 解析一份 HLS 文本。
 * baseUrl 必须是这份播放列表自己的最终地址。相对分片不能拿 master 的地址当基准，否则签名路径会对错目录。
 */
export function parseM3u8(text: string, baseUrl: string): ParsedPlaylist {
  const parser = new Parser();
  parser.push(text);
  parser.end();
  const manifest = parser.manifest;
  const warnings: string[] = [];
  const variants = readVariants(manifest.playlists, baseUrl);
  const audio = readAudio(manifest.mediaGroups?.AUDIO, baseUrl);
  const segments = readSegments(manifest.segments, baseUrl, warnings);
  const security = inspectSecurity(text, manifest.contentProtection, manifest.segments);
  const hasMaster = variants.length > 0;
  const hasMedia = segments.length > 0;

  if (hasMaster && hasMedia) {
    warnings.push('播放列表同时带有码率列表和分片，按 master 处理，分片留到选中的媒体列表再解析。');
  }
  if (!manifest.endList && hasMedia) {
    warnings.push('播放列表没有 EXT-X-ENDLIST，只能合成当前已经列出的分片，不是完整直播录像。');
  }

  return {
    kind: hasMaster ? 'master' : 'media',
    url: baseUrl,
    variants,
    audio,
    segments: hasMaster ? [] : segments,
    endList: Boolean(manifest.endList),
    independentSegments: Boolean(manifest.independentSegments),
    targetDuration: manifest.targetDuration,
    security,
    warnings,
  };
}

/**
 * master 里选一条视频和一个可选的独立音轨。
 * 视频按带宽最高，并且优先带分辨率或视频编码的档；纯音频档只在没有视频档时才退回。
 */
export function selectFromMaster(playlist: ParsedPlaylist): MasterSelection {
  if (playlist.kind !== 'master' || playlist.variants.length === 0) {
    throw new Error('不是带码率列表的 master playlist');
  }
  const variant = chooseVariant(playlist.variants);
  // 只有 STREAM-INF 点名的 AUDIO 组才是这条视频的独立音轨。没点名就认为音视频在同一组分片里。
  const audioPool = variant.audioGroupId
    ? playlist.audio.filter((item) => item.groupId === variant.audioGroupId)
    : [];
  const audio = audioPool.find((item) => item.default) ?? audioPool[0];
  const note = audio
    ? `视频选 ${describeVariant(variant)}，独立音轨选 ${audio.name}`
    : `视频选 ${describeVariant(variant)}，没有独立音轨 URI，音视频按同一条分片处理`;
  return { variant, audio, note };
}

/**
 * 把解析结果排成可下载的初始化段 + 分片。
 * 缺 offset 的 EXT-X-BYTERANGE 按规范从上一个同 URL 区间往后接，不能把每一段都从 0 开始下。
 */
export function planSegments(segments: ResolvedSegment[]): SegmentPlan {
  const warnings: string[] = [];
  // 媒体分片和 EXT-X-MAP 的字节区间各自连续，不能共用一个光标。
  const segmentCursor = new Map<string, number>();
  const mapCursor = new Map<string, number>();
  const planned: PlannedPiece[] = [];
  const inits: PlannedPiece[] = [];

  for (const segment of segments) {
    const range = continueRange(segment.url, segment.range, segmentCursor);
    if (segment.mapUrl) {
      const mapRange = continueRange(segment.mapUrl, segment.mapRange, mapCursor);
      inits.push({ url: segment.mapUrl, range: mapRange });
    }
    planned.push({ url: segment.url, range });
  }

  const uniqueInits = uniquePieces(inits);
  if (uniqueInits.length > 1) {
    warnings.push('EXT-X-MAP 中途变了。第一版不按不连续区间拆成多份文件。');
    return { init: null, segments: planned, initChanged: true, warnings };
  }
  return {
    init: uniqueInits[0] ?? null,
    segments: planned,
    initChanged: false,
    warnings,
  };
}

/** DRM 直接终止；AES-128 只警告并停止，调用方不能据此去实现解密。 */
export function blockReason(security: PlaylistSecurity): string | null {
  if (security.drm) {
    return '检测到 EME/DRM（SAMPLE-AES、Widevine、PlayReady 或 FairPlay）。不解密、不绕过，合成已终止。';
  }
  if (security.aes128) {
    return '检测到 EXT-X-KEY AES-128。本工具不实现解密，已停止合成。';
  }
  return null;
}

export function describeVariant(variant: VariantStream): string {
  const size = variant.resolution ? `${variant.resolution.width}x${variant.resolution.height}` : '未知分辨率';
  return `${size} / ${variant.bandwidth}bps`;
}

function chooseVariant(variants: VariantStream[]): VariantStream {
  const video = variants.filter((variant) => looksLikeVideo(variant));
  const pool = video.length > 0 ? video : variants;
  return pool.reduce((best, item) => (item.bandwidth > best.bandwidth ? item : best));
}

function looksLikeVideo(variant: VariantStream): boolean {
  if (variant.resolution) return true;
  const codecs = (variant.codecs ?? '').toLowerCase();
  if (!codecs) return true;
  return /avc1|hvc1|hev1|vp09|vp9|av01|dvh1/.test(codecs);
}

function readVariants(
  playlists: Array<{
    uri?: string;
    attributes?: {
      BANDWIDTH?: number;
      RESOLUTION?: { width?: number; height?: number };
      CODECS?: string;
      AUDIO?: string;
    };
  }> | undefined,
  baseUrl: string,
): VariantStream[] {
  const variants: VariantStream[] = [];
  for (const playlist of playlists ?? []) {
    if (!playlist.uri) continue;
    const width = playlist.attributes?.RESOLUTION?.width;
    const height = playlist.attributes?.RESOLUTION?.height;
    variants.push({
      url: resolveAgainst(baseUrl, playlist.uri),
      bandwidth: playlist.attributes?.BANDWIDTH ?? 0,
      codecs: playlist.attributes?.CODECS,
      audioGroupId: playlist.attributes?.AUDIO,
      resolution:
        typeof width === 'number' && typeof height === 'number' ? { width, height } : undefined,
    });
  }
  return variants;
}

function readAudio(
  groups:
    | Record<string, Record<string, { uri?: string; language?: string; default?: boolean }>>
    | undefined,
  baseUrl: string,
): AudioRendition[] {
  const renditions: AudioRendition[] = [];
  for (const [groupId, group] of Object.entries(groups ?? {})) {
    for (const [name, rendition] of Object.entries(group)) {
      if (!rendition.uri) continue;
      renditions.push({
        url: resolveAgainst(baseUrl, rendition.uri),
        groupId,
        name,
        language: rendition.language,
        default: Boolean(rendition.default),
      });
    }
  }
  return renditions;
}

function readSegments(
  segments:
    | Array<{
        uri?: string;
        duration?: number;
        map?: { uri?: string; byterange?: { length?: number; offset?: number } };
        byterange?: { length?: number; offset?: number };
      }>
    | undefined,
  baseUrl: string,
  warnings: string[],
): ResolvedSegment[] {
  const resolved: ResolvedSegment[] = [];
  for (const segment of segments ?? []) {
    if (!segment.uri) {
      warnings.push('跳过一个没有 URI 的分片');
      continue;
    }
    resolved.push({
      url: resolveAgainst(baseUrl, segment.uri),
      duration: segment.duration ?? 0,
      range: toRange(segment.byterange),
      mapUrl: segment.map?.uri ? resolveAgainst(baseUrl, segment.map.uri) : undefined,
      mapRange: toRange(segment.map?.byterange),
    });
  }
  return resolved;
}

function toRange(value: { length?: number; offset?: number } | undefined): ByteRange | undefined {
  if (!value || typeof value.length !== 'number') return undefined;
  return {
    length: value.length,
    offset: typeof value.offset === 'number' ? value.offset : undefined,
  };
}

/** 没写 offset 时从上一个同 URL 区间的结尾继续。明确写了 0 就从文件头开始。 */
function continueRange(url: string, range: ByteRange | undefined, cursor: Map<string, number>): ByteRange | undefined {
  if (!range) return undefined;
  const offset = range.offset ?? cursor.get(url) ?? 0;
  cursor.set(url, offset + range.length);
  return { offset, length: range.length };
}

function uniquePieces(pieces: PlannedPiece[]): PlannedPiece[] {
  const seen = new Set<string>();
  const unique: PlannedPiece[] = [];
  for (const piece of pieces) {
    const key = `${piece.url}|${piece.range?.offset ?? ''}|${piece.range?.length ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(piece);
  }
  return unique;
}

function inspectSecurity(
  text: string,
  contentProtection: Record<string, unknown> | undefined,
  segments: Array<{ key?: { method?: string } }> | undefined,
): PlaylistSecurity {
  const hints: string[] = [];
  let drm = Boolean(contentProtection && Object.keys(contentProtection).length > 0);
  let aes128 = false;
  if (drm) hints.push(`contentProtection:${Object.keys(contentProtection ?? {}).join(',')}`);

  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    const upper = trimmed.toUpperCase();
    if (!upper.startsWith('#EXT-X-KEY:') && !upper.startsWith('#EXT-X-SESSION-KEY:')) continue;
    if (/METHOD=NONE\b/.test(upper)) continue;
    if (DRM_LINE.test(upper)) {
      drm = true;
      hints.push(trimmed.slice(0, 180));
      continue;
    }
    // identity 是 AES-128 原始密钥格式，不是 DRM。这里只标记，不读取密钥。
    if (/METHOD=AES-128\b/.test(upper)) {
      aes128 = true;
      hints.push(trimmed.slice(0, 180));
    }
  }

  for (const segment of segments ?? []) {
    const method = (segment.key?.method ?? '').toUpperCase();
    if (!method || method === 'NONE') continue;
    if (method.includes('SAMPLE-AES')) {
      drm = true;
      hints.push(method);
    } else if (method === 'AES-128') {
      aes128 = true;
      hints.push(method);
    }
  }

  return { drm, aes128: aes128 && !drm, hints: dedupe(hints) };
}

function dedupe(values: string[]): string[] {
  return [...new Set(values)];
}
