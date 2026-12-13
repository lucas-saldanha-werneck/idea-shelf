# idea-shelf

[![CI](https://github.com/lucas-saldanha-werneck/idea-shelf/actions/workflows/test.yml/badge.svg)](https://github.com/lucas-saldanha-werneck/idea-shelf/actions/workflows/test.yml)
[![License](https://img.shields.io/github/license/lucas-saldanha-werneck/idea-shelf)](LICENSE)
[![Version](https://img.shields.io/badge/version-0.4.0-blue)](CHANGELOG.md)
[![plugin score (proposal)](https://img.shields.io/badge/plugin%20score%20(proposal)-98.8%20A-brightgreen)](https://github.com/NVIDIA/SkillEvaluator/issues/508)

A Claude Code mod that gives you a side pane for ideas that come up while Claude works. You park an
idea there without starting a new turn, so Claude keeps going on the current task. When you are
ready, one press sends the whole list.

[![idea-shelf demo: tap to open the video](https://github.com/user-attachments/assets/7cfd702d-5654-4e51-887b-8a91ffdd5997)](https://lucas-saldanha-werneck.github.io/idea-shelf/demo.mp4)

<table>
<tr>
<td align="center"><img src="https://github.com/user-attachments/assets/31f990f1-c468-4f6b-9c8e-aad15822d217" alt="The ideas pane beside a terminal while Claude keeps working" width="320"><br>In the terminal</td>
<td align="center"><img src="https://github.com/user-attachments/assets/27852a6b-1214-4071-9b52-0dbe90e46dfd" alt="The ideas pane in the Claude desktop app" width="320"><br>In the desktop app</td>
<td align="center"><img src="https://github.com/user-attachments/assets/2015d710-62ea-40ce-9d6f-0da6449a513c" alt="Summary: ideas parked, work uninterrupted" width="320"><br>The idea in short</td>
</tr>
</table>

This sketch shows roughly how the pane looks in a terminal with two ideas parked. It is not a
screenshot:

```
[ Park an idea          ] park
• add dark mode to settings
[ Send ] Edit Delete
• rename the config file
[ Send ] Edit Delete
[ Send all 2 ]
```

Each idea has one row of actions under it: Send (the main action, sends that idea), Edit, and
Delete (in red). With two or more ideas, Send all sends them together. In the side-stack pane the
section starts with an `Ideas · 2` heading, and an empty shelf folds to one line,
`Ideas · 0 ──── + Park`.

## What Claude sees

Nothing, until you press Send. Parking, editing and deleting ideas never reach the model. Send
submits one message, which Claude Code marks as sent by the idea-shelf plugin:

```
Ideas I parked on my idea shelf while we worked:
1. add dark mode to settings
2. rename the config file
```

If Claude is in the middle of a turn, the message waits until the turn ends.

## Install

At the prompt of a terminal Claude Code session:

```
/plugin marketplace add lucas-saldanha-werneck/lucas-tools
/plugin install idea-shelf@lucas-tools
```

From a shell, the same commands work with `claude plugin` in place of `/plugin`.

`/plugin` does not run in the desktop app. Install from a terminal with the user scope, and the mod
also loads in the desktop app's local Code sessions.

## Use

- The pane opens when a session starts. In a terminal, Claude Code only places a pane you did not
  ask for when the window is at least 144 columns wide (110 if you have opened it before). Below
  that it waits. `/ideas` opens it at any width.
- Type an idea in the field and press Enter (or the park button). Claude is not interrupted. Line
  breaks and runs of spaces in an idea become one space, so each idea is one line of the message.
- Edit opens the idea in a text field. Save it empty to delete it. Delete removes it.
- Send (on an idea's row) hands that idea to Claude; Send all N hands every idea not sent yet. The
  ideas do not leave the shelf right away: each one shows "waiting" until the message actually enters the chat. A message from a mod enters
  only once Claude's current turn has ended, so this can take a while. Then they leave. If the
  message does not get through (for example, a hook blocks it), the waiting mark goes away, the
  ideas are ready to send again, and a toast says so.
- A waiting idea has no Send, Edit or Delete button, because the message already carries it. Ideas you
  park meanwhile are not part of that message; Send sends them next.
- Each Send remembers its own ideas. If two Sends carry the same text, the first message entering
  removes only the first Send's idea. An idea leaves only if it still has the number and the text
  it was sent with: an idea edited meanwhile (here or in another session) stays.
- Send reads the saved shelf first, so ideas another session in the same folder already sent (and
  that left the shelf) are not sent again. Ideas the other session sent that are still waiting are
  still on the saved shelf (waiting marks are not saved), so pressing Send in both sessions before
  the first message enters can still send them twice.

### Saved per folder

The shelf is saved per working folder in the mod's store (`$.store`), one key per idea
(`shelf:<id>:<folder>`; a folder path too long for a store key is replaced by a short hash). It comes
back in a new session in the same folder and after reloading the app. Only Delete, or a sent message
entering the chat, takes an idea off.

- **`/clear`.** The Claude Code docs say a `/clear` ends the session and the process goes on under a
  new session id, with no new session start, and session state does not carry over. idea-shelf
  notices the new id on the next prompt, turn, `/ideas` or redraw and loads the shelf from the store
  again. A redraw may not write state, so it draws what the store holds and leaves the reload to a
  timer. It never writes an empty shelf over the saved one. If you `/clear` while sent
  ideas are still waiting, they come back as normal ideas, ready to send again. If that earlier
  message does enter after all, its ideas still leave, so they never reach Claude twice. This was
  tested the way the docs describe a `/clear`, not by hand.
- **Two sessions in the same folder** share one saved shelf. Every change re-reads the saved shelf,
  applies itself to that, and then writes only the ideas it added or edited and deletes only the
  ones it removed. Claude Code writes each store key under a lock on the store file, re-reading the
  file first, and ids are unique across sessions, so two sessions saving at the same moment keep both
  changes: one session never erases the other's ideas. The other session's ideas show up the next
  time this one changes something, and at the latest about 30 s later. Two sessions editing the same idea at once keep the last edit.
- Up to 0.3.6 the whole shelf was one key, `ideas:<folder>`. The first look at that folder moves it to
  a key per idea, then removes the old key.
- An empty shelf removes its key, so folders you no longer use leave nothing behind. If the store is
  full (Claude Code allows 4 MiB per plugin), empty shelves of other folders are dropped and the save
  is tried again. If it still fails, one line in the transcript says so and the changes stay in this
  session; the next change that can save applies them (adds, edits and deletes) to the saved shelf,
  the same way as for a shelf that could not be read (below).
- If the saved shelf cannot be read, nothing is written (that would go over ideas this session never
  saw). The changes stay in this session, and the next change that can read the store applies them to
  the saved shelf: new ideas get new numbers, and edits and deletes apply to ideas still as this
  session last saw them.

### Ideas from outside

Another program can leave an idea on a folder's shelf: a page on your phone, a chat bridge, a script.
It never writes the mod's store. It drops one JSON file in the **inbox folder**,
`$IDEA_SHELF_INBOX`, or `~/.local/share/idea-shelf/inbox` when that is not set:

```json
{ "folder": "/absolute/path/of/the/project", "text": "the idea", "source": "who sent it" }
```

- Write it under a temporary name (anything not ending in `.json`), then rename it to
  `<milliseconds>-<random>.json`. The rename is one step, so a session never reads half a file, and a
  new name each time means no idea is ever written over.
- A session open in that folder looks at the inbox when it starts and every 10 s. It claims the file
  by renaming it to a name of its own (if the rename fails, another session took it), adds the idea
  with ` [ext]` at the end (not twice), and removes the file. `folder` must be the session's working
  folder, spelled the same or leading to the same place through links. Files for other folders stay
  until a session of theirs opens.
- The text becomes one line of at most 1000 characters, like any idea.
- A claimed file left behind for 10 minutes (its session stopped halfway) goes back to the inbox, so
  in that rare case an idea can show up twice rather than be lost.

`bin/idea-shelf-add <folder> <text...>` (Python 3, no dependencies) writes such a file:

```sh
idea-shelf-add ~/code/my-app "try the cache before the database"
echo "a longer idea" | idea-shelf-add ~/code/my-app -
```

### See and send the ideas from outside

`bin/idea-shelf-ideas` (Python 3, no dependencies) lets another program show a folder's ideas and ask that
folder's session to send one of them to Claude:

```sh
idea-shelf-ideas list ~/code/my-app            # 1. add dark mode  2. try the cache [ext] ...
idea-shelf-ideas list ~/code/my-app --json     # with each idea's id
idea-shelf-ideas send ~/code/my-app 2 --note "start with the tests"
```

- `list` reads the mod's saved store file (the newest `idea-shelf_*.json` in `$IDEA_SHELF_STORE_DIR`, or
  `$CLAUDE_CONFIG_DIR/plugins/store`, or `~/.claude/plugins/store`) and the inbox, and never writes them. Ideas are
  numbered in shelf order; ideas still waiting in the inbox come last, and sends still waiting are listed apart.
  The waiting mark of a Send in progress is not saved, so it does not show.
- `send` drops one request file in the inbox:
  `{ "folder": "...", "send": { "id": <idea id>, "idea": "<its text>", "note": "..." }, "source": "..." }`.
  There is no `text`, so a 0.5.0 session leaves it alone. A session open in that folder (0.6.0 or later) claims it
  the same way as an idea, within about 10 s, and sends that idea as its Send button does. Under the list the message
  says the idea was sent from outside the session and asks Claude to implement it, followed by `My note: <note>` when
  there is one. With no session open in the folder, the request waits and the next session that opens sends it.
- An idea that is no longer on the shelf (deleted, or already sent) is not sent, and the session shows a toast. A
  request without an id (for an idea still waiting in the inbox) sends the shelf idea with that text, or the text alone.
- `--expect-id <id>` makes `send` refuse when idea `<n>` is no longer the idea with that id (the list changed).

Commands:

| Command | What it does |
| --- | --- |
| `/ideas` | Opens the pane and focuses it. Inside side-stack it runs side-stack's `/stack` instead. |
| `/ideas <text>` | Parks one idea (inside side-stack it also runs `/stack`, so you see it). |
| `/ideas send` | Sends the ideas that are not already waiting and says how many ("Sending 2 ideas to Claude."), or says "No ideas to send." It does not wait for the message to enter. |

There are no settings and nothing else to install. The only options are `IDEA_SHELF_INBOX` and, for `idea-shelf-ideas`, `IDEA_SHELF_STORE_DIR` (above).

## Examples

- Mid-task you think of something: type "add dark mode to settings" in the shelf field and press
  Enter. Claude is not interrupted and the idea shows in the list.
- You open the pane at any width with `/ideas`, fix a typo with Edit, or remove an idea with Delete.
- When ready you press Send 2. Claude gets one message, `Ideas I parked on my idea shelf while we
  worked:` followed by the numbered ideas, once its current turn ends.

## Works alone or inside side-stack

The desktop app and the terminal show each mod's pane as a separate tab, one at a time. If you also
use [side-stack](https://github.com/lucas-saldanha-werneck/side-stack), several mods share one pane
called "Stack" and are drawn one under the other. The mods that can share it are assumptions-pane,
idea-shelf, plan-checklist and clean-view.

- **Alone** (side-stack not installed): idea-shelf opens its own "Ideas" pane, as before.
- **With side-stack**: idea-shelf does not open its own pane (it closes it if it had already
  opened before side-stack loaded). It draws a section headed "Ideas" inside the Stack pane, and
  always draws the other mods' sections below it. To leave room for them, the section shows the
  first 6 ideas and a "Show all" button for the rest. If the own pane is still drawn somewhere, it
  shows one line, "Shown in the Stack pane (/stack)", so the list never shows twice.
- **Bringing the Stack pane forward.** A bare `/ideas`, and parking an idea with `/ideas <text>`,
  ask side-stack for its pane with nothing in the chat: idea-shelf counts its `showStack` value up,
  and side-stack (0.5.1 and later) opens its pane and answers with the same number. Parking does
  not ask when the pane is already open, or when your last prompt came through Remote Control
  (phone or claude.ai), where no pane shows. With an older side-stack, which does not answer,
  idea-shelf runs `/stack` as before (it shows as a prompt from this plugin).

side-stack counts as present when its `/stack` command is live, and nothing else is required.
side-stack's own session flag is not used, because a `/clear` starts a new session and session state
does not carry over. idea-shelf checks 100 ms and about 1.1 s after the session starts, because the
order in which mods load is not fixed. It checks again on every change, on every `/ideas`, and after
reloading the shelf for a new session id. If side-stack goes away, the own pane comes back on the
next change. While idea-shelf draws inside the stack it sets its own flag `idea-shelf.stacked` to
true, which side-stack reads to hide its install hint.

**Section order.** side-stack decides the order of the sections: install order by default, or the
order you set with side-stack's `/stack order`. idea-shelf draws its section in a box keyed
`side-stack:idea-shelf`, so side-stack can move it. When side-stack wants the section somewhere
idea-shelf cannot reach by drawing on top, it leaves an empty box keyed `side-stack:slot:idea-shelf`,
and idea-shelf puts its section there. With no such box (an older side-stack), the section goes on
top of the others, as in 0.2.

## Terminal and desktop app

**Terminal look and app look.** The drawing is split by surface: one look for the terminal, one for
the apps (desktop, mobile, VS Code). Today both draw the same tree. Where each look lives, and how to
change one without the other: side-stack's README,
[Shared guest code, and where the terminal and app looks live](https://github.com/lucas-saldanha-werneck/side-stack#shared-guest-code-and-where-the-terminal-and-app-looks-live).
This repo's `hooks/stack-guest.tsx` is a byte-identical copy of side-stack's (CI checks it): change
it there first.

## How it works

The mod is one hooks module (`hooks/register.tsx`). At session start it loads the saved shelf for
the folder, registers the `/ideas` command and opens its pane (or not, inside side-stack). Ideas are
kept in the mod's session state. Each change re-reads the saved shelf, applies itself, and writes
only the difference to `$.store` (a key per idea). Send claims the ideas that are not already waiting in one atomic update of the
shelf (so two presses never send an idea twice), marks them with that Send's number, builds the
numbered list and submits it with `$.prompt.submit`. The engine resolves that call with the prompt
once it has entered. The ideas leave when it resolves, or when the mod sees its own prompt pass the
hooks beneath without a drop, or when the turn that prompt starts begins. That last check matters
because in the app the submit's promise may never settle. A turn is matched to the oldest Send whose
message it carries. A dropped or failed prompt removes only that Send's marks.

## Uninstall

```
/plugin uninstall idea-shelf@lucas-tools
```

From a shell, the same commands work with `claude plugin` in place of `/plugin`.

## Limits

- Built and tested on Claude Code 2.1.319. It needs a version with mods (hooks modules).
- Ideas are saved in Claude Code's per-plugin store, not in a file you can edit.
- The waiting mark is not saved: an app reload while ideas are waiting brings them back as normal
  ideas, so if the message had already entered, you may see them again and delete them by hand.
- A real `/clear` was tried in a terminal session (Claude Code 2.1.319, with side-stack and the
  other mods loaded): the ideas stayed in the Stack section after `/clear`, after a second `/clear`,
  and after a prompt and its turn. The engine gives the session a new id, empties the session state
  and keeps the mod's module variables. Events can reach the mod between the session ending and the
  state being emptied, so idea-shelf keeps its "loaded for this session" marker in the session state
  itself. 0.3.0 kept it in a module variable and drew an empty shelf after a real `/clear`. The tests
  model both orders.
- Two sessions saving at the same moment keep both changes because each idea is its own store key and
  Claude Code writes a key under a lock on the store file (seen in the 2.1.322 engine code, and in a
  test with two real `claude -p` processes writing 60 times each: one shared key read and written
  back lost 27 of 120 writes, one key per write lost none). One gap remains: an idea one session
  edits while another deletes it may come back with the edit.
- While a session still runs 0.3.6 or older, it keeps writing the old single key, so an idea you
  deleted in a newer session can come back. Restart every session after updating.
- The side-stack mode is covered by the tests, with a stand-in for side-stack's flag and pane. The
  way mods share the pane was tried by hand with two throwaway mods in Claude Code 2.1.319;
  idea-shelf itself has not been tried by hand inside side-stack yet.
- The shelf keeps the last 200 ideas. An idea is cut at 1000 characters.
- The tests draw every view (own pane, stacked section, buttons, the Send flow) on both the
  `terminal` and `desktop` surfaces, and they use only elements both have (Box, Text, Button,
  Input). One difference: the terminal only places a pane you did not ask for when the window is wide
  enough (see Use). The docs state that rule in terminal columns only, and how the desktop app places
  such a pane was not checked. Nobody has tried it by hand in the desktop app.
- Not tested on the mobile app. Where the app draws no text fields, the pane shows
  "Type /ideas your idea to park one." and only the Delete and Send buttons.
- Tests: `claude plugin test .` and `claude plugin validate .`.

## Credits

The idea comes from the "Idea Shelf" mod in the AI LABS video [Claude Mods Are Insane... You Need To Try These Right Now](https://www.youtube.com/watch?v=ERNqRK6sMJY) (9 Oct 2026), [Idea Shelf at 08:52](https://www.youtube.com/watch?v=ERNqRK6sMJY&t=532). This code was written separately with Claude Code.

## License

MIT. See `LICENSE`.

Built with Claude Code

## Security

To report a vulnerability, see [SECURITY.md](SECURITY.md).
