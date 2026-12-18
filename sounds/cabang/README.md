# Recorded cabang voices (Scan resi 3PL)

Every successful scan says the name of the cabang — this is not optional.
Scanning at **Kartini** plays `kartini.mp3`. The page levels every recording
to the same firm loudness and makes it crisp (rumble cut, consonants lifted,
compressor), so a quiet and a loud recording sound alike over warehouse
noise.

## Quick start: natural Indonesian voice for every cabang

```
pip install --user edge-tts     # once
npm run sounds:generate         # one mp3 per cabang of Master Data, voice "Ardi" (id-ID-ArdiNeural)
```

It makes `<cabang>.mp3` for every cabang that has no file yet (a person's
recording is kept).

**Automatic:** when a cabang is added or renamed in Master Data → Kota tiap
wilayah, the server makes its voice by itself in the background (needs the
same Python + edge-tts on the server; `SCAN_TTS_AUTO=0` turns it off). The
machine-made voice of a name no cabang uses any more is removed — e.g.
"Subang Barat" renamed to "Cipeundeuy": `cipeundeuy.mp3` is made and
`subang-barat.mp3` goes. Machine-made files are listed in `.generated.json`;
any other file is a person's recording and is never removed or replaced
(except `npm run sounds:generate -- --force`).
`-- --force` re-makes all, `-- --only Kartini,Kalijati` only those. Only the
cabang names go to the online voice service; the files then play offline.
Other voice: `SCAN_TTS_VOICE=id-ID-GadisNeural` (female).

## Without a file

A cabang without a recording (or whose file cannot load) is still named: the
device's most natural Indonesian voice says it (Edge "Microsoft … Online
(Natural)", Chrome "Google Bahasa Indonesia" when present). That voice is
only a stand-in — record every cabang for the clearest result. Which ones are
missing:

```
npm run sounds:check
```

## Adding a cabang

1. Record the cabang name: a real voice, said once, **clearly and firmly**
   (as if calling it across the floor, not shouting), 0.5–2 s, little
   silence before and after, in a quiet room. Loudness does not need to be
   exact — playback levels it.
2. Save it as `.mp3` (best), `.m4a`, `.ogg` or `.wav`, at most 2 MB.
3. Name the file after the cabang as it is written in Master Data → Kota
   tiap wilayah. Letter case, spaces and a leading "Kab." / "Kota" do not
   matter:

   | Cabang in Master Data | File name            |
   |-----------------------|----------------------|
   | Kartini               | `kartini.mp3`        |
   | Subang Barat          | `subang-barat.mp3`   |
   | Kota Garut            | `garut.mp3`          |

4. Put the file in this folder. That is all: the list is read on every page
   load, no rebuild and no restart. Operators get it the next time they open
   the Scan page.

When the same cabang has several files, `.mp3` wins, then `.m4a`, `.ogg`,
`.wav`. Replacing a file is picked up too (its URL carries the file time).

## Other names or codes for a cabang (optional)

`aliases.json` in this folder maps another name or a code to a file:

```json
{ "KRT": "kartini", "Kartini Raya": "kartini" }
```

## Production

The folder can live outside the code (so a deploy never removes the
recordings): set `SCAN_SOUNDS_DIR=/path/to/sounds/cabang` in `.env`. The
files are served by `GET /api/loader-scan/sounds/<file>` to signed-in users
with `scan_resi.view` (`server/loader/scanSounds.js`).
