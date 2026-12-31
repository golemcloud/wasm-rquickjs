//! Positions of instrumented module sources in pre-initialization diagnostics.
//!
//! The loader declares an embedded module with a prologue and rewritten `import()` calls, and the
//! engine reports positions in that instrumented text. A failed initialization reports positions in
//! the module source that was given to the component, so that a source map of it applies.

use std::fmt::Write;
use std::ops::Range;
use std::sync::Mutex;

/// Text built from pieces of an original source and inserted text.
#[derive(Default)]
pub(crate) struct RewrittenSource {
    pub(crate) text: String,
    copies: Vec<Copied>,
}

/// `text[rewritten..rewritten + len]` is `original[original..original + len]`.
#[derive(Clone, Copy)]
struct Copied {
    rewritten: usize,
    original: usize,
    len: usize,
}

impl RewrittenSource {
    pub(crate) fn with_capacity(capacity: usize) -> Self {
        Self {
            text: String::with_capacity(capacity),
            copies: Vec::new(),
        }
    }

    pub(crate) fn insert(&mut self, text: &str) {
        self.text.push_str(text);
    }

    pub(crate) fn copy(&mut self, original: &str, range: Range<usize>) {
        let rewritten = self.text.len();
        self.text.push_str(&original[range.clone()]);
        match self.copies.last_mut() {
            Some(last)
                if last.rewritten + last.len == rewritten
                    && last.original + last.len == range.start =>
            {
                last.len += range.len();
            }
            _ if range.is_empty() => {}
            _ => self.copies.push(Copied {
                rewritten,
                original: range.start,
                len: range.len(),
            }),
        }
    }

    /// The copies of `original` in this text, which was rewritten from `source`, itself rewritten
    /// from `original`.
    fn copies_through(&self, source: &RewrittenSource) -> Vec<Copied> {
        let mut composed = Vec::new();
        for outer in &self.copies {
            for inner in &source.copies {
                let start = outer.original.max(inner.rewritten);
                let end = (outer.original + outer.len).min(inner.rewritten + inner.len);
                if start < end {
                    composed.push(Copied {
                        rewritten: outer.rewritten + (start - outer.original),
                        original: inner.original + (start - inner.rewritten),
                        len: end - start,
                    });
                }
            }
        }
        composed
    }
}

/// A line and a column in bytes, both counted from 1 like the engine does after the first line.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
struct Position {
    line: usize,
    column: usize,
}

impl Position {
    /// The position in the original text, where `from` and `to` are the starts of the same copy.
    fn translate(self, from: Position, to: Position) -> Position {
        if self.line == from.line {
            Position {
                line: to.line,
                column: to.column + (self.column - from.column),
            }
        } else {
            Position {
                line: to.line + (self.line - from.line),
                column: self.column,
            }
        }
    }
}

/// Converts ascending byte offsets to positions in one pass over the text.
struct PositionCursor<'a> {
    text: &'a [u8],
    offset: usize,
    position: Position,
}

impl<'a> PositionCursor<'a> {
    fn new(text: &'a str) -> Self {
        Self {
            text: text.as_bytes(),
            offset: 0,
            position: Position { line: 1, column: 1 },
        }
    }

    fn advance_to(&mut self, offset: usize) -> Position {
        for byte in &self.text[self.offset..offset] {
            if *byte == b'\n' {
                self.position.line += 1;
                self.position.column = 1;
            } else {
                self.position.column += 1;
            }
        }
        self.offset = offset;
        self.position
    }
}

struct CopiedPositions {
    start: Position,
    end: Position,
    original: Position,
}

struct ModulePositions {
    module: String,
    copies: Vec<CopiedPositions>,
}

impl ModulePositions {
    fn new(
        module: &str,
        original: &str,
        processed: &RewrittenSource,
        declared: &RewrittenSource,
    ) -> Self {
        let mut declared_cursor = PositionCursor::new(&declared.text);
        let mut original_cursor = PositionCursor::new(original);
        let copies = declared
            .copies_through(processed)
            .into_iter()
            .map(|copy| CopiedPositions {
                start: declared_cursor.advance_to(copy.rewritten),
                end: declared_cursor.advance_to(copy.rewritten + copy.len),
                original: original_cursor.advance_to(copy.original),
            })
            .collect();
        Self {
            module: module.to_string(),
            copies,
        }
    }

    /// A position in inserted text maps to the end of the copy before it, which is where the
    /// rewritten expression starts in the original.
    fn original(&self, position: Position) -> Option<Position> {
        let index = self.copies.partition_point(|copy| copy.start <= position);
        let copy = &self.copies[index.checked_sub(1)?];
        Some(position.min(copy.end).translate(copy.start, copy.original))
    }
}

static MODULES: Mutex<Vec<ModulePositions>> = Mutex::new(Vec::new());

/// Records how the loader instrumented `original` before it declares `module`.
pub(crate) fn record(
    module: &str,
    original: &str,
    processed: &RewrittenSource,
    declared: &RewrittenSource,
) {
    let positions = ModulePositions::new(module, original, processed, declared);
    MODULES.lock().unwrap().push(positions);
}

pub(crate) fn clear() {
    *MODULES.lock().unwrap() = Vec::new();
}

/// Replaces the positions in the stack frames of recorded modules with original positions.
pub(crate) fn restore(diagnostic: &str) -> String {
    restore_with(&MODULES.lock().unwrap(), diagnostic)
}

fn restore_with(modules: &[ModulePositions], diagnostic: &str) -> String {
    let mut restored = String::with_capacity(diagnostic.len());
    for line in diagnostic.split_inclusive('\n') {
        match original_frame(modules, line) {
            Some((range, position)) => {
                restored.push_str(&line[..range.start]);
                let _ = write!(restored, "{}:{}", position.line, position.column);
                restored.push_str(&line[range.end..]);
            }
            None => restored.push_str(line),
        }
    }
    restored
}

/// The `line:column` range in a stack frame line, `at module:line:column` or
/// `at function (module:line:column)`, and its original position.
fn original_frame(modules: &[ModulePositions], line: &str) -> Option<(Range<usize>, Position)> {
    let frame = line.trim_end();
    let location = frame.strip_suffix(')').unwrap_or(frame);
    let (rest, column) = location.rsplit_once(':')?;
    let (rest, line_number) = rest.rsplit_once(':')?;
    let module = modules.iter().find(|module| {
        rest.strip_suffix(module.module.as_str())
            .is_some_and(|before| {
                before.trim_start().starts_with("at ")
                    && (before.ends_with(" (") || before.trim() == "at")
            })
    })?;
    let position = module.original(Position {
        line: line_number.parse().ok()?,
        column: column.parse().ok()?,
    })?;
    Some((rest.len() + 1..location.len(), position))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `const a=1;import(x);boom();` with a prologue line, a rewritten `import(` and a rewritten
    /// `import.meta.main` before it.
    fn module() -> (String, ModulePositions) {
        let original = "first();\nif(import.meta.main)a();import(x);boom();\nlast();";
        let import = original.find("import(").unwrap();
        let after = import + "import(x)".len();
        let mut processed = RewrittenSource::default();
        processed.copy(original, 0..import);
        processed.insert("((specifier)=>wrapper(specifier))(x)");
        processed.copy(original, after..original.len());

        let main = processed.text.find("import.meta.main").unwrap();
        let mut declared = RewrittenSource::default();
        declared.insert("var require;false\n");
        declared.copy(&processed.text, 0..main);
        declared.insert("false");
        declared.copy(
            &processed.text,
            main + "import.meta.main".len()..processed.text.len(),
        );
        let positions = ModulePositions::new("user", original, &processed, &declared);
        (declared.text, positions)
    }

    fn position(text: &str, needle: &str) -> Position {
        PositionCursor::new(text).advance_to(text.find(needle).unwrap())
    }

    #[test]
    fn positions_after_every_rewrite_match_the_original() {
        let original = "first();\nif(import.meta.main)a();import(x);boom();\nlast();";
        let (declared, positions) = module();
        for needle in ["first", "if(", "a();", "boom", "last"] {
            assert_eq!(
                positions.original(position(&declared, needle)),
                Some(position(original, needle)),
                "{needle}"
            );
        }
        assert_eq!(
            positions.original(position(&declared, "wrapper")),
            Some(position(original, "import(x)"))
        );
        assert_eq!(positions.original(position(&declared, "var require")), None);
    }

    #[test]
    fn only_frames_of_recorded_modules_change() {
        let original = "first();\nif(import.meta.main)a();import(x);boom();\nlast();";
        let (declared, positions) = module();
        let from = position(&declared, "boom");
        let to = position(original, "boom");
        let line = |module: &str, position: Position| {
            format!(
                "Error: user:{l}:{c}\n    at run ({module}:{l}:{c})\n    at {module}:{l}:{c}\n    at <anonymous>",
                l = position.line,
                c = position.column
            )
        };
        let restored = restore_with(&[positions], &line("user", from));
        let (_, frames) = restored.split_once('\n').unwrap();
        let expected = line("user", to);
        assert_eq!(frames, expected.split_once('\n').unwrap().1);
        assert!(restored.starts_with(&format!("Error: user:{}:{}\n", from.line, from.column)));

        let (_, positions) = module();
        let other = line("other-user", from);
        assert_eq!(restore_with(&[positions], &other), other);
    }
}
