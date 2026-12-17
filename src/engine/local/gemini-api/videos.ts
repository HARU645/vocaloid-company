// prompt 안의 유튜브 주소를 찾아 API가 받는 모양으로 바꾼다.
const HOST = String.raw`(?:(?:www|m|music)\.)?youtube\.com`;
const ID = String.raw`([A-Za-z0-9_-]{11})(?![A-Za-z0-9_-])`;
const PATTERN = new RegExp(
  String.raw`https?://(?:${HOST}/(?:watch\?(?:[^\s#]*&)?v=|shorts/|live/)|youtu\.be/)${ID}`,
  "g",
);

/** 찾은 순서대로, 같은 영상은 한 번만 돌려준다. */
export function findYoutubeVideos(text: string): string[] {
  const ids = new Set<string>();
  for (const match of text.matchAll(PATTERN)) ids.add(match[1] as string);
  return [...ids].map((id) => `https://www.youtube.com/watch?v=${id}`);
}
