// m3u8-parser 没有随包发布可用的 TypeScript 声明，这里只声明本项目真正调用的表面。
declare module 'm3u8-parser' {
  export class Parser {
    push(chunk: string): void;
    end(): void;
    manifest: {
      endList?: boolean;
      targetDuration?: number;
      independentSegments?: boolean;
      playlistType?: string;
      contentProtection?: Record<string, unknown>;
      segments?: Array<{
        uri?: string;
        duration?: number;
        key?: { method?: string; uri?: string };
        map?: {
          uri?: string;
          byterange?: { length?: number; offset?: number };
        };
        byterange?: { length?: number; offset?: number };
      }>;
      playlists?: Array<{
        uri?: string;
        attributes?: {
          BANDWIDTH?: number;
          RESOLUTION?: { width?: number; height?: number };
          CODECS?: string;
          AUDIO?: string;
          NAME?: string;
        };
      }>;
      mediaGroups?: {
        AUDIO?: Record<
          string,
          Record<
            string,
            {
              uri?: string;
              language?: string;
              default?: boolean;
            }
          >
        >;
      };
    };
  }
}
