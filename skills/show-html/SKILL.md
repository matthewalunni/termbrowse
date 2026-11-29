---
name: show-html
description: Use after you write or change an HTML file meant to be looked at (a report, chart, diagram, mockup, prototype, generated docs or a test page), before you report back — offers to show it to the user in the terminal with `termbrowse <file>`, in Herdr in a pane beside yours. Applies alongside other skills used to make the page.
---

`termbrowse <file>` opens a local file in a Chrome drawn in the terminal (Kitty, Ghostty, Herdr). Use it to show the user an HTML page you made without them leaving the terminal. This browser is the user's, not yours: your `chrome-devtools` tools don't drive it. To check the page yourself, open it with your own tools (`new_page` on its `file://` URL).

## Make the page

Write one self-contained `.html` file: inline the CSS and scripts, or load them from a CDN. Chrome blocks a `file://` page from fetching other local files and from loading `<script type="module" src="...">`. If the page needs those, serve its folder (`python3 -m http.server 8765` in the background) and open `localhost:8765/page.html` instead of the file.

## In Herdr (`HC_TERMINAL_ID` is set)

Offer once to show it in a pane beside yours. When the user wants it, run this with the file's absolute path. It splits your pane even if another pane has focus:

```sh
file="$(cd "$(dirname "$f")" && pwd)/$(basename "$f")"   # $f: the HTML file you wrote
pane=$(herdr-app ls | jq -r --arg t "$HC_TERMINAL_ID" \
  '[.spaces[].tabs[].terminals[] | select(.terminal == $t) | .pane][0] // empty')
set --; [ -n "$pane" ] && set -- --pane "$pane"   # not ${pane:+...}: zsh would pass it as one word
herdr-app do pane.split --direction right "$@" \
  --argv "$(jq -cn --arg f "$file" '["termbrowse", $f]')"
```

If the pane closes at once, termbrowse failed to start. Your own shell isn't a Kitty terminal, so running it there shows only that; instead split again with `--argv "$(jq -cn --arg f "$file" '["sh","-c","termbrowse \"$1\" 2>/tmp/termbrowse-pane.err","sh",$f]')"` and read that file. Open one pane per page. After you change the file, don't open another pane: tell the user to press `r` in it to reload. When they're done, `:q` and Enter (or Ctrl-C) closes it.

## Claude artifacts

An artifact link (`https://claude.ai/artifact/…`) opens the same way, in place of the file: `termbrowse <link>`. Artifacts are private, so the pane shows "Sign in to view this page" unless the user has signed in to claude.ai with `termbrowse login https://claude.ai` (once; it is kept for later runs). If they haven't, offer the HTML file you published instead, or tell them about the login; signing in during the run is lost when it ends. Never set `headless = true` for this: claude.ai's bot check stops headless browsers. See the README's "Sign-in pages, bot checks and CAPTCHAs".

## Elsewhere

Don't try to open panes. Tell the user the command, with the absolute path:

```sh
termbrowse /path/to/page.html
```

If the pane shows a DNS error for an `https://` address made from the path (`https://page.html`, or `https://Users/…` for an absolute path) instead of the page, the installed termbrowse predates local files: use the URL form, `termbrowse file:///path/to/page.html`, there and in the Herdr command.
