//! Associates generated playback events with their original MML source ranges.

use mmlx::mdx::frontend::{self, MdxLocation};
use serde::Serialize;
use soundlog::mdx::{
    command::MdxCommand,
    convert::{MdxToVgmOptions, to_vgm_stream_generator_with_observer},
    package::MdxPackage,
};
use soundlog::vgm::{VgmCallbackStream, command::VgmCommand, stream::StreamResult};
use std::{cell::RefCell, rc::Rc};

#[derive(Clone, Debug, Serialize)]
pub struct SourceEvent {
    pub position: f64,
    pub channel: usize,
    pub kind: SourceEventKind,
    pub start: Option<usize>,
    pub end: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tempo: Option<u8>,
}

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SourceEventKind {
    Note,
    Rest,
    Clear,
    Tempo,
}

pub struct SourceTrace {
    stream: VgmCallbackStream<'static>,
    events: Rc<RefCell<Vec<SourceEvent>>>,
    observer_error: Rc<RefCell<Option<String>>>,
    sample: u64,
    finished: bool,
}

impl SourceTrace {
    pub fn new(source: &str, looped: bool) -> Result<Self, String> {
        let parsed = frontend::parse(source).map_err(|error| error.to_string())?;
        let compiled = frontend::compile(&parsed).map_err(|error| error.to_string())?;
        let mdx = compiled.document().clone();
        let mut locations = Vec::with_capacity(mdx.tracks.len());
        for (track, commands) in mdx.tracks.iter().enumerate() {
            let mut track_locations = Vec::with_capacity(commands.len());
            for (index, command) in commands.iter().enumerate() {
                let span = compiled
                    .source_map()
                    .get(&MdxLocation::TrackCommand { track, index });
                let timed = matches!(command, MdxCommand::Note(_) | MdxCommand::Rest(_));
                let clear = matches!(
                    command,
                    MdxCommand::EndOfTrack(_) | MdxCommand::EndOfTrackLoop(_)
                );
                let tempo = match command {
                    MdxCommand::Tempo(tempo) => Some(tempo.value.max(1)),
                    _ => None,
                };
                let event = if (timed && span.is_some()) || clear || tempo.is_some() {
                    let span = span.map(|span| (span.start(), span.end()));
                    Some(SourceEvent {
                        position: 0.0,
                        channel: track,
                        kind: if clear {
                            SourceEventKind::Clear
                        } else if tempo.is_some() {
                            SourceEventKind::Tempo
                        } else if matches!(command, MdxCommand::Note(_)) {
                            SourceEventKind::Note
                        } else {
                            SourceEventKind::Rest
                        },
                        start: if clear {
                            None
                        } else if tempo.is_some() {
                            None
                        } else {
                            span.map(|(start, _)| start)
                        },
                        end: if clear {
                            None
                        } else if tempo.is_some() {
                            None
                        } else {
                            span.map(|(_, end)| end)
                        },
                        tempo,
                    })
                } else {
                    None
                };
                track_locations.push(event);
            }
            locations.push(track_locations);
        }
        let options = MdxToVgmOptions {
            loop_count: if looped { None } else { Some(1) },
            ..Default::default()
        };
        let events = Rc::new(RefCell::new(Vec::new()));
        let observed = Rc::clone(&events);
        let observer_error = Rc::new(RefCell::new(None::<String>));
        let callback_error = Rc::clone(&observer_error);
        let generator = to_vgm_stream_generator_with_observer(
            MdxPackage { mdx, pdx: None },
            options,
            move |event| {
                let Some(location) = locations
                    .get(event.data.track)
                    .and_then(|track| track.get(event.data.command_index))
                else {
                    let mut error = callback_error.borrow_mut();
                    if error.is_none() {
                        *error = Some(format!(
                            "Invalid MDX execution position: track {}, command {}",
                            event.data.track, event.data.command_index
                        ));
                    }
                    return;
                };
                let Some(mut location) = location.clone() else {
                    return;
                };
                location.position = event.sample as f64 / 44100.0;
                observed.borrow_mut().push(location);
            },
        )
        .map_err(|error| error.to_string())?;
        let stream = VgmCallbackStream::from_generator(generator);
        Ok(Self {
            stream,
            events,
            observer_error,
            sample: 0,
            finished: false,
        })
    }

    pub fn position(&self) -> f64 {
        self.sample as f64 / 44100.0
    }

    pub fn next(&mut self, until: f64) -> Result<(Vec<SourceEvent>, bool), String> {
        if !until.is_finite() || until < 0.0 {
            return Err("Invalid playback source position".into());
        }
        if let Some(error) = self.observer_error.borrow().clone() {
            return Err(error);
        }
        let mut commands = 0;
        while !self.finished
            && self.sample as f64 / 44100.0 <= until
            && self.events.borrow().len() < 256
            && commands < 8192
        {
            commands += 1;
            let result = self
                .stream
                .next()
                .transpose()
                .map_err(|error| error.to_string())?;
            if let Some(error) = self.observer_error.borrow().clone() {
                return Err(error);
            }
            match result {
                Some(StreamResult::Command(VgmCommand::WaitSamples(wait))) => {
                    self.sample += u64::from(wait.0)
                }
                None => self.finished = true,
                _ => {}
            }
        }
        let (events, has_pending) = {
            let mut events = self.events.borrow_mut();
            let count = events.len().min(256);
            let batch = events.drain(..count).collect();
            (batch, !events.is_empty())
        };
        Ok((events, self.finished && !has_pending))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use soundlog::chip::Ym2151Spec;

    #[test]
    fn nested_repeats_and_escapes_keep_original_note_times() {
        for source in [
            "A t120 o4 [c8 [d16 e16]2]2 f4",
            "A t120 o4 [[c8 / d8]2 e8]2 f4",
            "A t120 o4 W c4\nP o1 [r8 SA]2",
        ] {
            let parsed = mmlx::mdx::parse(source).unwrap();
            let mdx = mmlx::mdx::compile(&parsed).unwrap();
            let mut original = VgmCallbackStream::from_generator(
                (
                    MdxPackage { mdx, pdx: None },
                    MdxToVgmOptions {
                        loop_count: Some(1),
                        ..Default::default()
                    },
                )
                    .into(),
            );
            let times = Rc::new(RefCell::new(Vec::new()));
            let observed = Rc::clone(&times);
            original.on_write(move |_, spec: Ym2151Spec, sample, _| {
                if spec.register == 8 && spec.value & 0x78 != 0 && spec.value & 7 == 0 {
                    observed.borrow_mut().push(sample as f64 / 44100.0);
                }
            });
            for result in original {
                result.unwrap();
            }
            let mut trace = SourceTrace::new(source, false).unwrap();
            let mut traced = Vec::new();
            for _ in 0..100 {
                let (events, done) = trace.next(10.0).unwrap();
                traced.extend(
                    events
                        .iter()
                        .filter(|event| {
                            event.channel == 0
                                && event.start.is_some_and(|start| {
                                    matches!(source.as_bytes()[start], b'a'..=b'g')
                                })
                        })
                        .map(|event| event.position),
                );
                if done {
                    break;
                }
            }
            assert_eq!(traced, *times.borrow(), "{source}");
        }
    }

    #[test]
    fn repeats_rests_pcm_and_unicode_keep_original_source_locations() {
        let source = "; 日本語\nA t120 o4 [c8 r8]2 d4\nP o1 r4 c4";
        let mut trace = SourceTrace::new(source, false).unwrap();
        let mut events = Vec::new();
        for _ in 0..100 {
            let (batch, done) = trace.next(10.0).unwrap();
            events.extend(batch);
            if done {
                break;
            }
        }
        let notes = events
            .iter()
            .filter(|event| event.channel == 0 && event.start.is_some())
            .collect::<Vec<_>>();
        assert_eq!(
            notes
                .iter()
                .map(|event| &source[event.start.unwrap()..event.end.unwrap()])
                .collect::<Vec<_>>(),
            ["c8", "r8", "c8", "r8", "d4"]
        );
        assert!(notes[2].position > notes[0].position);
        assert!(
            events
                .iter()
                .any(|event| event.channel == 8 && event.start.is_some())
        );
        assert!(
            events
                .iter()
                .any(|event| event.channel == 0 && matches!(event.kind, SourceEventKind::Clear))
        );
    }

    #[test]
    fn source_trace_marks_tempo_changes_at_their_playback_positions() {
        let mut trace = SourceTrace::new("A t120 o4 c4 t60 d4", false).unwrap();
        let mut events = Vec::new();
        for _ in 0..100 {
            let (batch, done) = trace.next(10.0).unwrap();
            events.extend(batch);
            if done {
                break;
            }
        }

        let tempos = events
            .iter()
            .filter(|event| matches!(event.kind, SourceEventKind::Tempo))
            .collect::<Vec<_>>();
        assert_eq!(tempos.len(), 2);
        assert_eq!(tempos[0].tempo, Some(216));
        assert_eq!(tempos[1].tempo, Some(175));
        assert!((tempos[1].position - 0.49152).abs() < 1.0 / 44100.0);
    }

    #[test]
    fn source_trace_batches_more_than_256_events_without_dropping_them() {
        let source = format!("A t120 o4 {}", vec!["c16"; 300].join(" "));
        let mut trace = SourceTrace::new(&source, false).unwrap();
        let mut events = Vec::new();
        for _ in 0..10 {
            let (batch, done) = trace.next(100.0).unwrap();
            assert!(batch.len() <= 256);
            events.extend(batch);
            if done {
                break;
            }
        }
        assert_eq!(
            events
                .iter()
                .filter(|event| matches!(event.kind, SourceEventKind::Note) && event.start.is_some())
                .count(),
            300
        );
    }

    #[test]
    fn legacy_end_of_track_loop_offsets_inside_commands_keep_source_trace_valid() {
        let source = "A r4 L r8 [c8 d8]2";
        let mut trace = SourceTrace::new(source, false).unwrap();
        let mut events = Vec::new();
        for _ in 0..100 {
            let (batch, done) = trace.next(10.0).unwrap();
            events.extend(batch);
            if done {
                break;
            }
        }
        let notes = events
            .iter()
            .filter_map(|event| {
                let start = event.start?;
                Some(&source[start..event.end?])
            })
            .collect::<Vec<_>>();
        assert_eq!(notes, ["r4", "r8", "c8", "d8", "c8", "d8"]);
    }
}
