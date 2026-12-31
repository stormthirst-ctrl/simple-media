# Simple Media

Search all your images, videos and sounds in Foundry VTT from one index that every world shares. No dependencies.

> **AI-generated module: use at your own discretion.**
> This module's code and text were made with the help of generative AI. It is provided as-is. Please try it in a test world first.

## Install
Unzip into Foundry's `Data/modules/` so that `Data/modules/simple-media/module.json` exists, restart Foundry and turn the module on in each world.

## Use
- **Open:** Shift+M, the film icon in the Token and Tile controls, or the button in the Scenes tab. GM only.
- **First time:** choose which folders to index. Every other world then uses that index straight away.
- **Search:** all words must match the file or folder name. `-word` leaves files out.
- **Filter:** choose the type of file, and what it is for: maps, tokens, tiles and objects, portraits, icons, handouts, visual effects, music, ambience or sound effects. What a file is for is guessed from its folder and file name, so a folder called `Maps` or `Tokens` helps. Files that give no clue are under "Other".
- **Place:** drag a picture or video onto the map. The size comes from names such as `Table_3x2.png`, otherwise from the "Pixels per square" setting.
- **Fill in a field:** any Foundry file window has a "Search with Simple Media" button.
- **New files:** choose their folder, then "Check for new files". With "Everything" chosen, all folders are checked. Files are never picked up by themselves.
- **Previews:** made the first time you see a file, then kept for every world. "Make previews" does a whole list ahead of time.

## Where things are kept
`Data/simple-media/` holds the index and previews. It is outside the module, so updates don't touch it. Deleting it is safe: you only need to index again.

A preview is not remade if you replace a picture with another of the same name. Delete `Data/simple-media/thumbs` to start previews afresh.
