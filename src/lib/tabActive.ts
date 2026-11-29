/**
 * Whether the tab a component lives in is the one on screen. Tabs stay
 * loaded when you switch away (nothing reloads, no work is lost), so a view
 * that polls or animates (live previews, meters) checks this and rests while
 * its tab is hidden.
 */
import { createContext, useContext } from "react";

export const TabActiveContext = createContext(true);

export function useTabActive(): boolean {
  return useContext(TabActiveContext);
}
