// TAS entries are defined here.
//
// To add a TAS:
//   1. Put the file you want people to download in the "tases" folder.
//   2. Copy one of the { ... } blocks below, paste it into the list, and fill it in.
//
//   id       - short unique name used in the page link (letters, numbers, dashes; no spaces)
//   title    - the name shown in the list and on the TAS's page
//   youtube  - link to the showcase video
//   download - path to the file in the "tases" folder
//
// Optional:
//   instructions - if an entry has this, its Download button opens a separate page
//                  with a "Download Script" button and these instructions in a text
//                  box below it. Write the text between the two ` marks; it can span
//                  as many lines as you like. Leave it out for a normal direct download.
//
// Entries appear on the site in the order they are listed here.

const TASES = [
  {
    id: "SMW_SMB1",
    title: "Fully Functional Super Mario Bros in Super Mario World",
    youtube: "https://www.youtube.com/watch?v=DduhyhaW_rE",
    download: "tases/SMB1 in SMW.py",
    instructions: `Due to copyright law I am unfortunately unable to provide the TAS replay file for this TAS.
    (Since it contains the all the game code, graphics, and audio for Super Mario Bros)
    What I CAN provide however, is a script to generate a 1 to 1 copy of the TAS, 
    using a local copy of the game code, graphics, and audio.
    
    How to use the script:
  
    You will need python 3.6 or newer installed on the system.
    You will need a copy of Doppleganger's Super Mario Bros disassembly (Can be found easily online)
    You will need a copy of the graphics in a .chr file (Or A .nes file for the game itself)
    
    To run the script (In Windows):
    
    1. Open powershell (terminal)
    2. run this command (replace the example paths with the proper ones):
    
    python "Path/to/script" "Path/to/disassembly" "path/to/chr/or/nes/file" "Path/to/output/TAS/replay"
    
    This will generate the TAS replay file to the location specified in the output path
    
    I apologies for the inconvience.`
  },

  {
    id: "SMB3_Calculator",
    title: "Working Calculator in SMB3",
    youtube: "https://www.youtube.com/watch?v=kOHKXRN3y1o",
    download: "tases/SMB3 Calculator.bk2",
  },
];
