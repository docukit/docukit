# Design

The default is what `@lexical/y` does on Yjs 14. What is different has its
reason here. `/internal/lexical-flat` in the docs has the measurements.

## What it stores

All the lines of a zone are in one `text()`. Each one goes between two letters
that no user types, a START (`‹`) and an END (`›`):

```
‹hello›‹world›
```

| In the editor                             | In the document                                                                                                                               |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| A paragraph, a heading, a list item       | A line. The START names it, and has its type and props                                                                                        |
| A list                                    | Nothing: each of its items says its list (`g`) and its level (`l`)                                                                            |
| Bold, a color, a link, a comment          | A range: a key of the root with the ids of its letters                                                                                        |
| An image or a mention in a line           | One letter, with its type and props                                                                                                           |
| A horizontal rule, a video                | A line without letters                                                                                                                        |
| A table, a row, a cell, any other element | A line without letters, and a node with the text of what is in it. All those nodes are children of the root, and each one says its line (`l`) |

`src/attrs.ts` has the names of what a letter or a line has, and `src/ranges.ts`
the form of a range.

## How it works

- **An edit of the user** (`src/write`). Lexical records the exact edits of each
  text and says which nodes are new. The binding reads the lines that changed,
  finds each letter by its id, and writes only the difference: letters typed and
  deleted, lines moved, ranges. It never writes to put something in order.
- **An edit of somebody else** (`src/show`). `Dirt` notes the places that a
  change touched. The lines there are read again, and the nodes of Lexical that
  still fit are kept.
- **Any document is some lines** (`readLines`). Two people can delete the marks
  of one line at the same time. The binding reads the line without them, and
  does not write them again: two people would write them twice.
- **The editor can be behind the document**: the user composes a letter, or
  Lexical did not commit an edit yet. The binding keeps the ids of the letters
  that each line shows (`Binding.shown`), and writes what the user changed since
  then, not all that is different from the document. While the user composes, a
  change of that line waits: also if it splits it, joins it to another one or
  makes it a list item, as the browser ends a composition whose nodes go.
- **An app of an older version** keeps the props that it does not know, and gives
  them to what the user types in the same node. If it
  does not have the class of a node, the editor shows the rest and is read-only,
  and `onError` gets the types.

## Undo

The document undoes what the user did, and leaves what other people wrote since
then (`doc.undoManager`). Where that goes depends on what the step did, so the
binding keeps a note of it in the step, and puts it in its place before the undo
is committed (`src/undoStep.ts`). It is one change for everyone else.

| The step                                   | Somebody else then                     | Undo                                                                                                 |
| ------------------------------------------ | -------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Moves a line                               | Types in it                            | The line goes back with what they typed                                                              |
| Moves a line                               | Joins the two ones that were around it | It goes after that line, which is one still                                                          |
| Types over a word                          | Types after the new word               | The old word comes back before what they typed                                                       |
| Inserts a table (or another container)     | Types in it                            | All of the step stays, and it is not one any more. `@lexical/y` keeps the table, and undoes the rest |
| Moves lines out of a table, in `ordered()` | Moves the table to between them        | The same: the table would go in itself                                                               |

A redo does the same: one that would delete a table where somebody else typed
since the undo does nothing.

That is for `UNDO_COMMAND` and `REDO_COMMAND`: an app that calls
`doc.undoManager.undo()` does only what the document does.

What is typed over a word goes before the letters that go. Then what somebody
else types after that word at the same time is after the new one.

## What is different from `@lexical/y`

| Choice           | `@lexical/y`                              | Here                      | Why                                                                                         |
| ---------------- | ----------------------------------------- | ------------------------- | ------------------------------------------------------------------------------------------- |
| Move a line      | Deletes it and writes it again            | Moves its letters         | What somebody types in it goes with it. Yjs has no move                                     |
| Formats          | Two items in the text, a start and an end | Ranges out of the text    | Nothing can lose one of its two sides, and there is no cleanup                              |
| Style of a text  | One value                                 | One for each CSS property | A color and a size of two people both stay. `font` and `font-size` keep their order (`s:`)  |
| Marks of a line  | One, at its end                           | One at each side          | The end of a line and the start of the next one are two places, and two people can use both |
| Lists of an item | All of them, with the outer ones          | Only its own              | A change of an outer list does not write in the items of the inner ones                     |

## The two modes

- In `crdt()` a line that goes takes its two marks with it.
- In `ordered()` a letter that is deleted takes with it what somebody else types
  next to it at the same time. So a join hides the END (`x`), and Backspace does
  not lose what is typed at the end of the line. That costs about 60 bytes for
  each two lines that are joined.
- Only new edits need that: the 50 last updates that hid some ENDs keep them, and
  an update hides 50 at most. The next one deletes the oldest ones. Without the
  limit, 10,000 times Enter and Backspace left a document of 558 kB, and to delete
  4,000 lines took seconds.

## Choices with a price

- The undo of a step that made a table where somebody else wrote does nothing, and
  that step is gone. What is done with less than half a second between is one step
  (`mergeInterval`), so it can have more: a paragraph typed right before the table
  stays, and no undo takes it back. `@lexical/y` undoes that part. Here the
  document has undone all when the binding can look at it, and to undo only a part
  needs a hook in its undo.
- A delete of many lines names each one, about 19 bytes for each in `ordered()`:
  a delete of a range does nothing if somebody moved a part of it away. Only a
  delete of all the document, with more than 50 lines, is one range: 4,000 lines
  are 68 bytes, not 70 kB. What somebody else writes between them goes too, and if
  they move the first or the last line away at the same time, the rest can stay.
- A merged cell can say more rows than its table has, if somebody else deleted
  one, and then the commands of a table of Lexical throw. The editor shows it
  until the last row, and the document stays as it is: an undo of the other person
  gives the row back. Who adds or deletes a row there writes what they see.
- An empty line that somebody deletes stays if somebody else types in it. It is
  one more Backspace for the first one, and no text goes to another line.

## What it does not do

- What somebody types inside something that another person deletes goes with it.
- A line that somebody moves to between two lines that another person joins at the
  same time splits them again: nothing is lost, but the join is.
- The undo of `ordered()` leaves letters that were typed at once if somebody else
  deleted the first or the last one of them. The binding does not change that.
- Two tables that go one into the other at the same time are not in the document.
  In `crdt()` an undo of one of the two moves gives both back. In `ordered()`
  nothing does.
- An outer list without items of its own has the type of the first list in it. Its
  props are not kept, and the ones of the item that holds it are not either.
- A range that another one covers stays in the document of `crdt()`: 1,000 times
  bold and not bold are about 7 kB.
- The named slots of Lexical (`$setSlot`) are not stored: it is an open question
  whether they replace nested editors (see `/internal/lexical-flat`). One could be
  a prop of its host with the id of a `LexicalDocNode`, as `@lexical/y` does.
- A prop of an inline element that is a list is one value, unless its schema says
  that it is a set. The ids of a `MarkNode` are one.
- What the `selectionTransform` of a class changes when somebody else's edit is
  shown is not in the document until the user edits there: Lexical runs it in the
  update that shows the edit, and says nothing of it. No package of Lexical has
  one that changes the content.
- A list item with blocks (a quote, a code block) needs a newer Lexical: in 0.54.0
  its class does not declare them.
