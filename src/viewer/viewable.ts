/** What the viewer plays or shows (WebView2 can decode these). Kept apart so the app shell need not load the viewer to test a path. */
export const DECODABLE = /\.(mp4|m4v|mov|mkv|webm|mp3|m4a|aac|wav|flac|ogg|oga|opus|png|jpe?g|gif|webp|bmp|avif)$/i;
/** What opens in the viewer from a drop or a tab address: what WebView2 decodes. Older formats (avi, wmv...) are rejected there with a reason (tabDrop) but still listed in folders (LISTED). */
export const VIEWABLE = DECODABLE;
/** Songs and other sound files: played like a video, with a cover instead of a picture. */
export const SOUND = /\.(mp3|m4a|aac|wav|flac|ogg|oga|opus|wma|aiff?|mka)$/i;
export const PICTURE = /\.(png|jpe?g|gif|webp|bmp|avif)$/i;
/**
 * What the viewer lists in folders, drops and playlists: everything it plays plus the
 * formats WebView2 often cannot decode (avi, wmv, flv, mpg, ts, 3gp, wma, aiff). Those are
 * named, not dropped silently; the error card offers the Windows player.
 */
export const LISTED = /\.(mp4|m4v|mov|mkv|webm|ogv|avi|wmv|flv|mpe?g|ts|m2ts|mts|3gp|3g2|mp3|m4a|aac|wav|flac|ogg|oga|opus|wma|aiff?|mka|png|jpe?g|gif|webp|bmp|avif)$/i;
