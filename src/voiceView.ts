import { randomBytes } from 'node:crypto';
import { basename } from 'node:path';
import {
	commands, ConfigurationTarget, ExtensionContext, Position, Range, Selection, TextDocument, TextEditor, TextEditorRevealType, Uri,
	WebviewView, WebviewViewProvider,
	window, workspace, WorkspaceEdit, type OutputChannel
} from 'vscode';
import type { LanguageClient } from 'vscode-languageclient/node';
import type { Wasm } from '@vscode/wasm-wasi/v1';
import { EmulationSession } from './emulation';
import { createMidiInput, MidiInputConnection, type MidiInputPort } from './midiInput';
import { NanoDriveConnection, openNanoDrivePort, type NanoDriveAdpcmMode, type NanoDriveCodec, type NanoDriveInput, type NanoDrivePort } from './nanodrive';
import { NanoDriveWorker } from './nanodriveWorker';
import { NanoDriveThreadClient } from './nanodriveThreadClient';
import { PlaybackSourceTracker, PlaybackTimelineTracker, selectionTraceSource } from './playbackSource';
import { requestMmlPlaybackState, type MmlPlaybackState, type MmlPlaybackStateScan } from './mmlPlaybackState';
import type { McpServerController } from './mcpServer';
import { findPdx, resolveUri } from './tasks';

interface VoiceDefinition {
	number: number;
	algorithm: number;
	feedback: number;
	operatorMask: number;
	operators: Record<string, number>[];
	position: { line: number; character: number };
	range?: { start: { line: number; character: number }; end: { line: number; character: number } };
	parameterRanges: { start: { line: number; character: number }; end: { line: number; character: number } }[];
}

interface VoiceAtPosition extends VoiceDefinition {
	name?: string | null;
}

interface InvalidVoiceAtPosition {
	invalidParameters: string[];
	number?: number;
	name?: string | null;
}

interface SerialPortInfo {
	path: string;
	manufacturer?: string;
	serialNumber?: string;
	vendorId?: string;
	productId?: string;
}

async function listSerialPorts(): Promise<SerialPortInfo[]> {
	const { autoDetect } = await import('@serialport/bindings-cpp');
	return autoDetect().list();
}

export async function listMidiInputPorts(): Promise<string[]> {
	const { Input } = await import('@julusian/midi');
	const input = new Input();
	try {
		return Array.from({ length: input.getPortCount() }, (_, index) => input.getPortName(index));
	} finally {
		input.destroy();
	}
}

const buildSettingsDefaults = {
	format: 'both', onSave: false, outputDirectory: 'build', pdx: '',
	adpcmMode: 'resample', loopCount: 0, maxSeconds: 1200
};

const buildSettingsValidators: Record<keyof typeof buildSettingsDefaults, (value: unknown) => boolean> = {
	format: value => typeof value === 'string' && ['both', 'mdx', 'vgm'].includes(value),
	onSave: value => typeof value === 'boolean',
	outputDirectory: value => typeof value === 'string' && value.trim().length > 0,
	pdx: value => typeof value === 'string',
	adpcmMode: value => typeof value === 'string' && ['through', 'resample', 'lpf'].includes(value),
	loopCount: value => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 4294967295,
	maxSeconds: value => typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 4294967295
};

function utf16OffsetAtUtf8Byte(source: string, byteOffset: number): number | undefined {
	if (!Number.isSafeInteger(byteOffset) || byteOffset < 0) { return undefined; }
	let bytes = 0;
	let characters = 0;
	for (const character of source) {
		if (bytes === byteOffset) { return characters; }
		bytes += Buffer.byteLength(character);
		if (bytes > byteOffset) { return undefined; }
		characters += character.length;
	}
	return bytes === byteOffset ? characters : undefined;
}

export function registerVoiceView(
	context: ExtensionContext,
	getClient: () => LanguageClient | undefined,
	wasm?: Wasm,
	playbackLog?: OutputChannel,
	mcpServer?: McpServerController
): VoiceViewProvider {
	const provider = new VoiceViewProvider(context, getClient, undefined, undefined, undefined, wasm,
		undefined, undefined, playbackLog, mcpServer);
	context.subscriptions.push(provider,
		window.registerWebviewViewProvider('mmlx.voice', provider, { webviewOptions: { retainContextWhenHidden: true } }),
		commands.registerCommand('mmlx.showVoicePanel', () => commands.executeCommand('mmlx.voice.focus')),
		commands.registerCommand('mmlx.playSelection', () => provider.playEditorSelection()),
		commands.registerCommand('mmlx.play', () => provider.playbackShortcut('play')),
		commands.registerCommand('mmlx.playFromCursor', () => provider.playbackShortcut('playFromCursor')),
		commands.registerCommand('mmlx.stopPlayback', () => provider.stopPlaybackCommand()),
		commands.registerCommand('mmlx.toggleVoiceLock', () => provider.toggleVoiceLock()),
		commands.registerCommand('mmlx.resetSoundChip', () => provider.resetSoundChip().catch(error => {
			void window.showErrorMessage(`Sound chip reset failed: ${error instanceof Error ? error.message : String(error)}`);
		})));
	return provider;
}

export class VoiceViewProvider implements WebviewViewProvider {
	private view: WebviewView | undefined;
	private webviewReady = false;
	private pendingPlaybackShortcut?: 'play' | 'playFromCursor';
	private editor = window.activeTextEditor;
	private sequence = 0;
	private timer: ReturnType<typeof setTimeout> | undefined;
	private editToken = 0;
	private editing = false;
	private savingSettings = false;
	private readonly settingsErrorNotifications = new Map<string, string>();
	private serialPorts: SerialPortInfo[] = [];
	private serialLoading = false;
	private serialError = '';
	private readonly nanodrive: NanoDriveConnection | NanoDriveThreadClient;
	private readonly nanodriveWorker?: NanoDriveWorker;
	private readonly nanodriveAvailable: boolean;
	private nanodriveLog?: OutputChannel;
	private serialFolder = '';
	private midiPorts: string[] = [];
	private midiLoading = false;
	private midiError = '';
	private readonly midiInput: MidiInputConnection;
	private readonly emulation?: EmulationSession;
	private emulationConnected = false;
	private readonly playback?: EmulationSession;
	private readonly playbackSources?: PlaybackSourceTracker;
	private readonly playbackTimeline?: PlaybackTimelineTracker;
	private readonly selectionPlaybackSources?: PlaybackSourceTracker;
	private selectionPlaybackTimer: ReturnType<typeof setInterval> | undefined;
	private selectionPlaybackStartedAt = 0;
	private selectionPlaybackSamples = 0;
	private keyboardSampleRate = 48000;
	private selectionTrace?: { document: TextDocument; source: string; documentOffsets: number[] };
	private selectionTraceStarted = false;
	private postResetMmlState?: MmlPlaybackState;
	private pendingSelectionState?: { previous: MmlPlaybackState; next: MmlPlaybackState; committed: boolean };
	private pendingInputState?: { previous: MmlPlaybackState | undefined; next: MmlPlaybackState; committed: boolean };
	private selectionStateRequest = 0;
	private playbackDocument?: TextDocument;
	private playbackTimelineDocument?: TextDocument;
	private readonly starterDocuments = new WeakSet<TextDocument>();
	private initialPlaybackCursor?: { document: TextDocument; position: Position };
	private playbackConnected = false;
	private browserPlayback = false;
	private browserPdxLoader?: (name: string) => Promise<Uint8Array>;
	private playbackMode = 'emulation';
	private playbackId = 0;
	private lastPlaybackError = '';
	private playbackState = { playing: false, paused: false, loading: false, position: 0, finished: false, error: '' };
	private playbackMuted = 0;
	private outputId = 0;
	private keyboardOutputMode = 'emulation';
	private voiceTesting = false;
	private voiceLocked = false;
	private resettingOutput = false;
	private voiceTestVoice = '';
	private voiceTestSource: 'selection' | 'input' = 'input';
	private pitchBendValue = 8192;
	private bendTimer: ReturnType<typeof setTimeout> | undefined;
	private pendingBends = new Map<string, Extract<NanoDriveInput, { type: 'pitchBend' }>>();
	private readonly sustainPedals = new Set<string>();
	private readonly midiSustainChannels = new Set<number>();
	private keyboardSustainActive = false;
	private midiFolder = '';
	private editTarget: { document: TextDocument; version: number; token: number; voice: VoiceDefinition } | undefined;
	private snapshot: { voice: VoiceDefinition | null; name?: string | null; invalidNumber?: number | null; source: string; retained: boolean; error: boolean; warning?: string[] } = {
		voice: null, name: null, source: '', retained: false, error: false
	};

	constructor(private readonly context: ExtensionContext, private readonly getClient: () => LanguageClient | undefined,
		private readonly getSerialPorts: () => Promise<SerialPortInfo[]> = listSerialPorts,
		private readonly getMidiInputPorts: () => Promise<string[]> = listMidiInputPorts,
		createInput: () => Promise<MidiInputPort> = createMidiInput, wasm?: Wasm,
		openSerial: (path: string) => Promise<NanoDrivePort> = openNanoDrivePort, codec?: NanoDriveCodec,
		private readonly playbackLog?: OutputChannel, private readonly mcpServer?: McpServerController) {
		const threaded = !!wasm && !codec && openSerial === openNanoDrivePort;
		this.nanodriveWorker = wasm && !threaded ? new NanoDriveWorker(context.extensionUri, wasm,
			error => { void this.nanodrive.disconnect(error); }) : undefined;
		this.nanodriveAvailable = threaded || !!codec || !!this.nanodriveWorker;
		this.playbackSources = wasm ? new PlaybackSourceTracker(new NanoDriveWorker(context.extensionUri, wasm), message => {
			if (this.playbackState.playing || this.playbackState.loading) { void window.showWarningMessage(`Playback highlighting: ${message}`); }
		}) : undefined;
		this.playbackTimeline = wasm ? new PlaybackTimelineTracker(new NanoDriveWorker(context.extensionUri, wasm),
			events => { void this.view?.webview.postMessage({ type: 'playbackTimeline', events,
				document: this.playbackTimelineDocument?.uri.toString() ?? '', version: this.playbackTimelineDocument?.version ?? -1 }); }) : undefined;
		this.selectionPlaybackSources = wasm ? new PlaybackSourceTracker(new NanoDriveWorker(context.extensionUri, wasm), message => {
			if (this.voiceTestSource === 'selection') { void window.showWarningMessage(`Selection playback highlighting: ${message}`); }
		}) : undefined;
		const callbacks: ConstructorParameters<typeof NanoDriveThreadClient> = [
			Uri.joinPath(context.extensionUri, 'dist', 'nanodriveThread.js').fsPath,
			Uri.joinPath(context.extensionUri, 'server', 'target', 'wasm32-wasip1-threads', 'release', 'mmlx-nanodrive.wasm').fsPath,
			state => {
				if (state.error) { this.notifySettingsError('serial', 'NanoDrive8', state.error); }
				else { this.clearSettingsErrorNotification('serial'); }
				this.updateConnectionMarker();
				this.sendSerialSettings();
			}, state => {
			if (this.keyboardOutputMode !== 'nanodrive8') { return; }
			if (state.connected) { this.nanodrive.setVoice(this.snapshot.voice); this.restoreInputState(); }
			void this.view?.webview.postMessage({ type: 'outputConnection', target: 'keyboard', mode: 'nanodrive8', id: this.outputId, ...state });
		}, state => {
			void this.view?.webview.postMessage({ type: 'nanoDrivePlayback', busy: state.busy });
			if (this.playbackMode !== 'nanodrive8') { return; }
			Object.assign(this.playbackState, state, { paused: false });
			if (state.playing) { void this.playbackSources?.setPosition(state.position); }
			else if (!state.busy) { this.playbackSources?.stop(); }
			this.sendPlayback();
		}, message => {
			if (!this.nanodriveLog) {
				this.nanodriveLog = window.createOutputChannel('mmlx NanoDrive8');
				context.subscriptions.push(this.nanodriveLog);
			}
			this.nanodriveLog.appendLine(`${new Date().toISOString()} ${message}`);
		}, (playing, error) => { if (this.keyboardOutputMode === 'nanodrive8') { this.setVoiceTesting(playing, error); } },
		keys => { if (this.playbackMode === 'nanodrive8') { void this.view?.webview.postMessage({ type: 'playbackKeys', id: this.playbackId, mode: 'nanodrive8', keys }); } }];
		const [entry, enginePath, onState, onOutput, onPlayback, onDiagnostic, onVoiceTest, onKeys] = callbacks;
		const outputCallbacks = [onOutput, onPlayback, onDiagnostic, onVoiceTest, onKeys] as const;
		this.nanodrive = threaded ? new NanoDriveThreadClient(entry, enginePath, onState, onOutput, onPlayback, onDiagnostic, onVoiceTest, onKeys, () => {
			const folder = this.buildSettingsFolder();
			return process.platform === 'win32' && process.arch === 'x64'
				&& workspace.getConfiguration('mmlx', folder?.uri).get<boolean>('serial.windowsNative', false)
				? Uri.joinPath(context.extensionUri, 'dist', 'native', 'mmlx-nanodrive.exe').fsPath : undefined;
		}) : new NanoDriveConnection(async params => {
			if (codec) { return codec(params); }
			if (!this.nanodriveWorker) { throw new Error('NanoDrive8 engine is not available.'); }
			return this.nanodriveWorker.request(params);
		}, onState, openSerial, undefined, ...outputCallbacks);
		this.emulation = wasm ? new EmulationSession(context.extensionUri, wasm,
			state => {
				this.emulationConnected = state.connected;
				this.updateConnectionMarker();
				if (this.keyboardOutputMode === 'emulation') {
					if (state.connected) { this.restoreInputState(); }
					void this.view?.webview.postMessage({ type: 'outputConnection', target: 'keyboard', mode: 'emulation', id: this.outputId, ...state });
				}
			},
			pcm => {
				if (this.voiceTesting && this.voiceTestSource === 'selection') {
					this.selectionPlaybackSamples += pcm.byteLength / 8;
					void this.selectionPlaybackSources?.setPosition(this.selectionPlaybackSamples / this.keyboardSampleRate);
				}
				void this.view?.webview.postMessage({ type: 'emulationPcm', id: this.outputId, pcm });
			}, undefined,
			(playing, error) => { if (this.keyboardOutputMode === 'emulation') { this.setVoiceTesting(playing, error); } },
			undefined,
			dormant => { void this.view?.webview.postMessage({ type: 'emulationDormant', id: this.outputId, dormant }); }) : undefined;
		this.playback = wasm ? new EmulationSession(context.extensionUri, wasm,
			state => {
				if (this.browserPlayback) { return; }
				this.playbackConnected = state.connected;
				if (this.playbackMode !== 'emulation') { return; }
				this.playbackState.loading = state.connecting;
				this.playbackState.playing = state.connected;
				this.playbackState.paused = false;
				this.playbackState.error = state.error;
				if (!state.connected && !state.connecting) { this.playbackSources?.stop(); }
				this.updateConnectionMarker();
				this.sendPlayback();
			},
			pcm => { void this.view?.webview.postMessage({ type: 'playbackPcm', id: this.playbackId, pcm }); },
			progress => {
				if (this.playbackMode !== 'emulation') { return; }
				const changed = Math.floor(progress.position * 10) !== Math.floor(this.playbackState.position * 10)
					|| progress.finished !== this.playbackState.finished;
				Object.assign(this.playbackState, progress);
				if (changed) { this.sendPlayback(); }
			}, undefined,
			keys => { if (this.playbackMode === 'emulation') { void this.view?.webview.postMessage({ type: 'playbackKeys', id: this.playbackId, mode: 'emulation', keys }); } }) : undefined;
		this.midiInput = new MidiInputConnection(state => {
			if (state.error) { this.notifySettingsError('midi', 'MIDI input', state.error); }
			else { this.clearSettingsErrorNotification('midi'); }
			if (!state.connected) { this.restoreKeyboardSustainForMidi(); }
			this.sendMidiSettings();
		}, createInput,
			notes => { void this.view?.webview.postMessage({ type: 'midiNotes', notes }); },
			event => {
				if (event.type === 'sustain') {
					this.setSustain(1, event.channel, event.pressed);
				} else if (event.type === 'pitchBend') {
					this.note({ ...event, source: 1 });
					this.pitchBendValue = event.value;
					this.note({ type: 'pitchBend', source: 0, channel: 0, value: event.value });
					void this.view?.webview.postMessage({ type: 'pitchBend', value: event.value });
				} else {
					this.note({ ...event, source: 1 });
					if (event.type !== 'allOff') { void this.view?.webview.postMessage({ type: 'midiNote', event }); }
				}
			});
		context.subscriptions.push(
			window.onDidChangeTextEditorSelection(event => this.follow(event.textEditor)),
			window.onDidChangeActiveTextEditor(editor => { this.follow(editor); this.sendBuildSettings(); this.sendConnectionSettings(); }),
			workspace.onDidChangeWorkspaceFolders(() => { this.sendBuildSettings(); this.sendConnectionSettings(); }),
			workspace.onDidChangeConfiguration(event => {
				if (event.affectsConfiguration('mmlx.build')) { this.sendBuildSettings(); }
				if (event.affectsConfiguration('mmlx.serial') || event.affectsConfiguration('mmlx.midi')) { this.sendConnectionSettings(); }
			}),
			workspace.onDidChangeTextDocument(event => {
				if (event.document === this.playbackDocument) {
					this.updatePlaybackTimeline();
					this.sendPlaybackCursor(window.activeTextEditor);
				}
				if (event.document.uri.toString() === this.editor?.document.uri.toString()) {
					this.sendEditorSelection(window.activeTextEditor);
					this.schedule();
				}
			}),
			workspace.onDidCloseTextDocument(document => {
				if (document === this.playbackDocument) {
					this.playbackDocument = undefined;
					this.updatePlaybackTimeline();
					this.stopPlayback();
				}
				if (document.uri.toString() === this.editor?.document.uri.toString()) {
					this.editor = undefined;
					this.sequence++;
					this.editTarget = undefined;
					if (!this.voiceLocked) {
						this.snapshot = { voice: null, name: null, source: '', retained: false, error: false };
					}
					this.send();
				}
			})
		);
	}

	async resolveWebviewView(view: WebviewView): Promise<void> {
		this.view = view;
		this.webviewReady = false;
		this.updateConnectionMarker();
		const media = Uri.joinPath(this.context.extensionUri, 'assets', 'webview');
		const icons = Uri.joinPath(this.context.extensionUri, 'assets', 'icon');
		view.webview.options = { enableScripts: true, localResourceRoots: [media, icons,
			Uri.joinPath(this.context.extensionUri, 'server', 'target', 'wasm32-wasip1', 'release')] };
		this.context.subscriptions.push(
			view.webview.onDidReceiveMessage(message => {
				if (message?.type === 'ready') {
					this.webviewReady = true;
					this.outputId = 0;
					this.keyboardOutputMode = 'emulation';
					void this.nanodrive.disconnect();
					this.emulation?.disconnect();
					this.stopPlayback();
					this.send(); this.schedule(); this.sendBuildSettings();
					this.sendEditorSelection(window.activeTextEditor);
					this.sendPlaybackCursor(window.activeTextEditor);
					void this.view?.webview.postMessage({ type: 'midiNotes', notes: this.midiInput.notes });
					void this.view?.webview.postMessage({ type: 'pitchBend', value: this.pitchBendValue });
					void this.view?.webview.postMessage({ type: 'sustainState', active: this.sustainPedals.size > 0 });
					void this.refreshSerialPorts(); void this.refreshMidiInputPorts();
					if (this.pendingPlaybackShortcut) {
						const action = this.pendingPlaybackShortcut;
						this.pendingPlaybackShortcut = undefined;
						void this.view?.webview.postMessage({ type: 'playbackShortcut', action });
					}
				}
				else if (message?.type === 'openStarter') { void this.openStarter(); }
				else if (message?.type === 'openPdxStarter') { void this.openPdxStarter(); }
				else if (message?.type === 'buildPdx') {
					void commands.executeCommand('mmlx.buildPdx').then(undefined, error =>
						window.showErrorMessage(`Could not start PDX build: ${error instanceof Error ? error.message : String(error)}`));
				}
				else if (message?.type === 'build') {
					void commands.executeCommand('mmlx.build').then(undefined, error =>
						window.showErrorMessage(`Could not start build: ${error instanceof Error ? error.message : String(error)}`));
				}
				else if (message?.type === 'stepifySelection') {
					void commands.executeCommand('mmlx.stepifySelection').then(undefined, error =>
						window.showErrorMessage(`Could not stepify the MML selection: ${error instanceof Error ? error.message : String(error)}`));
				}
				else if (message?.type === 'editVoice') { void this.edit(message); }
				else if (message?.type === 'toggleVoiceLock') { this.toggleVoiceLock(); }
				else if (message?.type === 'updateBuildSetting') { void this.updateBuildSetting(message); }
				else if (message?.type === 'setMcpEnabled') { this.setMcpEnabled(message); }
				else if (message?.type === 'getBuildSettings') { this.sendBuildSettings(); }
				else if (message?.type === 'getSerialPorts') { void this.refreshSerialPorts(); }
				else if (message?.type === 'updateSerialConnection') { void this.updateSerialConnection(message); }
				else if (message?.type === 'updateSerialNative') { void this.updateSerialConnection(message, true); }
				else if (message?.type === 'setSerialConnection') { void this.setSerialConnection(message); }
				else if (message?.type === 'getMidiInputPorts') { void this.refreshMidiInputPorts(); }
				else if (message?.type === 'updateMidiInput') { void this.updateMidiInput(message); }
				else if (message?.type === 'setMidiInputConnection') { void this.setMidiInputConnection(message); }
				else if (message?.type === 'setOutputConnection') { void this.setOutputConnection(message); }
				else if (message?.type === 'resetOutput') { void this.resetOutput(message); }
				else if (message?.type === 'voiceTestAction') { void this.voiceTestAction(message); }
				else if (message?.type === 'playbackAction') { void this.playbackAction(message); }
				else if (message?.type === 'playbackTimelineNavigate') { void this.navigatePlaybackTimeline(message); }
				else if (message?.type === 'browserPlaybackState' && this.browserPlayback && message.id === this.playbackId
					&& this.playbackMode === 'emulation' && workspace.isTrusted && typeof message.position === 'number'
					&& Number.isFinite(message.position) && message.position >= 0 && typeof message.finished === 'boolean') {
					this.playbackState.position = message.position; this.playbackState.finished = message.finished;
					if (message.ready === true) {
						this.playbackConnected = true; this.playbackState.loading = false; this.playbackState.playing = true;
						this.updateConnectionMarker();
					}
					this.sendPlayback();
				}
				else if (message?.type === 'browserPlaybackAsset' && this.browserPlayback && message.id === this.playbackId
					&& workspace.isTrusted && typeof message.name === 'string' && message.name.length <= 4096) {
					const id = this.playbackId; const load = this.browserPdxLoader;
					void (async () => {
						try {
							if (!load) { throw new Error('Playback canceled.'); }
							const bytes = await load(message.name);
							if (bytes.length > 16 * 1024 * 1024) { throw new Error('PDX is too large (maximum 16 MiB).'); }
							if (id === this.playbackId && this.browserPlayback) { void this.view?.webview.postMessage({ type: 'browserPlaybackAsset', id, bytes: new Uint8Array(bytes) }); }
						} catch (error) {
							if (id === this.playbackId && this.browserPlayback) { void this.view?.webview.postMessage({ type: 'browserPlaybackAsset', id, error: String(error) }); }
						}
					})();
				}
				else if (message?.type === 'playbackPosition' && message.id === this.playbackId && message.mode === 'emulation'
					&& this.playbackMode === 'emulation' && this.playbackState.playing && workspace.isTrusted
					&& typeof message.position === 'number' && Number.isFinite(message.position) && message.position >= 0
					&& message.position <= this.playbackState.position + 0.1) { void this.playbackSources?.setPosition(message.position); }
				else if (message?.type === 'playbackMute' && workspace.isTrusted && Number.isInteger(message.muted)
					&& message.muted >= 0 && message.muted <= 511 && message.id === this.playbackId && message.mode === this.playbackMode) {
					this.playbackMuted = message.muted;
					if (this.playbackMode === 'nanodrive8') { void this.nanodrive.setMuted(message.muted); }
					else { this.playback?.setMuted(message.muted); }
				}
				else if (message?.type === 'playbackVolume' && message.mode === 'nanodrive8' && workspace.isTrusted
					&& typeof message.volume === 'number' && Number.isFinite(message.volume) && message.volume >= 0 && message.volume <= 1) {
					void this.nanodrive.setVolume(message.volume);
				}
				else if (message?.type === 'playbackRender' && message.id === this.playbackId
					&& (this.playbackState.playing || this.playbackState.paused) && !this.playbackState.finished) { this.playback?.request(message.blocks); }
				else if (message?.type === 'emulationRender' && message.id === this.outputId && this.keyboardOutputMode === 'emulation') { this.emulation?.request(message.blocks); }
				else if (message?.type === 'emulationNote' && message.id === this.outputId) {
					if (message.event === 'pitchBend' && Number.isInteger(message.value) && message.value >= 0 && message.value <= 16383) {
						this.pitchBendValue = message.value;
						this.midiInput.setPitchBends(message.value);
						this.note({ type: 'pitchBend', source: 0, channel: 0, value: message.value });
						this.midiInput.pitchBends.forEach((value, channel) => this.note({ type: 'pitchBend', source: 1, channel, value }));
					}
					if (['noteOn', 'noteOff'].includes(message.event) && Number.isInteger(message.note)
						&& message.note >= 0 && message.note <= 127 && Number.isInteger(message.velocity)
						&& message.velocity >= 0 && message.velocity <= 127) {
						this.note({ type: message.event, source: 0, channel: 0, note: message.note, velocity: message.velocity });
					}
				}
				else if (message?.type === 'keyboardSustain' && message.id === this.outputId
					&& typeof message.active === 'boolean' && workspace.isTrusted
					&& (this.keyboardOutputMode === 'nanodrive8' && this.nanodrive.outputState.connected
						|| this.keyboardOutputMode === 'emulation' && this.emulationConnected)) {
					this.setSustain(0, 0, message.active);
				}
			}),
			view.onDidChangeVisibility(() => {
				if (view.visible) { this.schedule(); }
				else { this.note({ type: 'allOff', source: 0 }); }
			}),
			view.onDidDispose(() => {
				if (this.view === view) { this.view = undefined; this.webviewReady = false; void this.disconnectNanoDrive(); this.emulation?.disconnect(); this.stopPlayback(); this.sequence++; this.midiInput.disconnect(); }
			})
		);
		const template = new TextDecoder().decode(await workspace.fs.readFile(Uri.joinPath(media, 'voice.html')));
		const nonce = randomBytes(16).toString('hex');
		view.webview.html = template
			.replaceAll('{{cspSource}}', view.webview.cspSource)
			.replaceAll('{{nonce}}', nonce)
			.replaceAll('{{iconUri}}', view.webview.asWebviewUri(Uri.joinPath(icons, 'mmlx.png')).toString())
			.replaceAll('{{styleUri}}', view.webview.asWebviewUri(Uri.joinPath(media, 'voice.css')).toString())
			.replaceAll('{{scriptUri}}', view.webview.asWebviewUri(Uri.joinPath(media, 'voice.js')).toString());
		this.follow(window.activeTextEditor);
		this.sendBuildSettings();
		this.sendConnectionSettings();
	}

	private async openStarter(): Promise<void> {
		try {
			const content = new TextDecoder().decode(await workspace.fs.readFile(Uri.joinPath(this.context.extensionUri, 'assets', 'mml', 'a-little-prelude.mml')));
			const document = await workspace.openTextDocument({ language: 'mmlx', content });
			this.starterDocuments.add(document);
			await window.showTextDocument(document, { preview: false });
		} catch (error) {
			void window.showErrorMessage(`Could not open example MML: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	private async openPdxStarter(): Promise<void> {
		try {
			const content = new TextDecoder().decode(await workspace.fs.readFile(
				Uri.joinPath(this.context.extensionUri, 'assets', 'webview', 'example.pdx.json')));
			const document = await workspace.openTextDocument({ language: 'json', content });
			await window.showTextDocument(document, { preview: false });
		} catch (error) {
			void window.showErrorMessage(`Could not open PDX JSON example: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	private async setOutputConnection(message: { target: unknown; mode: unknown; connected: unknown; sampleRate?: unknown; id?: unknown }): Promise<void> {
		if (message.target === 'keyboard' && this.voiceTesting) {
			this.emulation?.stopVoiceTest(); await this.nanodrive.stopVoiceTest();
		}
		this.flushPitchBends();
		if (!['keyboard', 'playback'].includes(String(message.target)) || typeof message.connected !== 'boolean') { return; }
		if (message.target === 'keyboard' && Number.isInteger(message.id)) { this.outputId = message.id as number; }
		if (!message.connected) {
			if (message.target === 'keyboard') { this.emulation?.disconnect(); await this.nanodrive.disconnectOutput(); }
			else { void this.view?.webview.postMessage({ type: 'outputConnection', target: 'playback', connected: false, connecting: false }); }
			return;
		}
		if (message.target !== 'keyboard' || !workspace.isTrusted || !['emulation', 'nanodrive8'].includes(String(message.mode))
			|| (message.mode === 'emulation' && !this.emulation) || (message.mode === 'nanodrive8' && (!this.nanodriveAvailable || !this.nanodrive.state.connected || this.nanodrive.playbackState.busy))) {
			void this.view?.webview.postMessage({ type: 'outputConnection', target: message.target, id: message.id,
				connected: false, connecting: false, error: 'This output is not available.' });
			return;
		}
		this.keyboardOutputMode = message.mode as string;
		if (message.mode === 'nanodrive8') {
			this.emulation?.disconnect();
			await this.nanodrive.connectOutput(this.snapshot.voice);
		} else {
			const id = this.outputId;
			await this.nanodrive.disconnectOutput();
			if (id === this.outputId && this.keyboardOutputMode === 'emulation') {
				this.keyboardSampleRate = message.sampleRate as number;
				await this.emulation!.connect(message.sampleRate as number, this.snapshot.voice);
			}
		}
	}

	private async resetOutput(message: { id: unknown; mode: unknown }): Promise<void> {
		if (message.id !== this.outputId || message.mode !== this.keyboardOutputMode || this.resettingOutput || !workspace.isTrusted) { return; }
		const id = this.outputId;
		this.postResetMmlState = {};
		this.pendingSelectionState = undefined;
		this.pendingInputState = undefined;
		this.sendEditorSelection(window.activeTextEditor);
		this.resettingOutput = true;
		clearTimeout(this.bendTimer); this.bendTimer = undefined; this.pendingBends.clear();
		try {
			if (this.keyboardOutputMode === 'nanodrive8') { await this.nanodrive.resetOutput(this.snapshot.voice); }
			else { await this.emulation?.reset(this.snapshot.voice); }
		} finally {
			this.resettingOutput = false;
			if (id === this.outputId) {
				this.setVoiceTesting(false); this.restoreInputState();
				void this.view?.webview.postMessage({ type: 'outputReset', id, connected: this.keyboardOutputMode === 'nanodrive8' ? this.nanodrive.outputState.connected : this.emulationConnected });
			}
		}
	}

	async resetSoundChip(): Promise<void> {
		const connected = this.keyboardOutputMode === 'nanodrive8'
			? this.nanodrive.outputState.connected
			: this.keyboardOutputMode === 'emulation' && this.emulationConnected;
		if (!connected || this.resettingOutput
			|| (this.keyboardOutputMode === 'nanodrive8' && this.nanodrive.playbackState.busy)) { return; }
		void this.view?.webview.postMessage({ type: 'outputResetting', id: this.outputId });
		await this.resetOutput({ id: this.outputId, mode: this.keyboardOutputMode });
	}

	private note(command: Exclude<NanoDriveInput, { type: 'init' | 'voice' } | { type: 'stop' }>): void {
		if (command.type === 'pitchBend') {
			this.pendingBends.set(`${command.source}:${command.channel}`, command);
			this.bendTimer ??= setTimeout(() => this.flushPitchBends(), 16);
			return;
		}
		this.flushPitchBends();
		this.sendNote(command);
	}

	private setSustain(source: number, channel: number, pressed: boolean): void {
		if (source === 0) {
			this.keyboardSustainActive = pressed;
			this.applySustain(0, 0, pressed);
			for (let midiChannel = 0; midiChannel < 16; midiChannel++) {
				this.applySustain(1, midiChannel, this.midiSustainChannels.has(midiChannel) || pressed);
			}
			return;
		}
		this.keyboardSustainActive = false;
		if (pressed) { this.midiSustainChannels.add(channel); } else { this.midiSustainChannels.delete(channel); }
		this.applySustain(0, 0, false);
		for (let midiChannel = 0; midiChannel < 16; midiChannel++) {
			this.applySustain(1, midiChannel, this.midiSustainChannels.has(midiChannel));
		}
	}

	private applySustain(source: number, channel: number, pressed: boolean): void {
		const key = `${source}:${channel}`;
		if (this.sustainPedals.has(key) === pressed) { return; }
		if (pressed) { this.sustainPedals.add(key); } else { this.sustainPedals.delete(key); }
		this.sendNote({ type: 'sustain', source, channel, pressed });
		void this.view?.webview.postMessage({ type: 'sustainState', active: this.sustainPedals.size > 0 });
	}

	private restoreKeyboardSustainForMidi(): void {
		if (!this.midiSustainChannels.size) { return; }
		this.midiSustainChannels.clear();
		for (let channel = 0; channel < 16; channel++) {
			this.applySustain(1, channel, this.keyboardSustainActive);
		}
	}

	private flushPitchBends(): void {
		clearTimeout(this.bendTimer); this.bendTimer = undefined;
		for (const command of this.pendingBends.values()) { this.sendNote(command); }
		this.pendingBends.clear();
	}

	private restoreInputState(): void {
		if (this.pitchBendValue !== 8192) { this.note({ type: 'pitchBend', source: 0, channel: 0, value: this.pitchBendValue }); }
		this.midiInput.pitchBends.forEach((value, channel) => {
			if (value !== 8192) { this.note({ type: 'pitchBend', source: 1, channel, value }); }
		});
		for (const key of this.sustainPedals) {
			const [source, channel] = key.split(':').map(Number);
			this.sendNote({ type: 'sustain', source, channel, pressed: true });
		}
		void this.view?.webview.postMessage({ type: 'pitchBend', value: this.pitchBendValue });
	}

	private sendNote(command: Exclude<NanoDriveInput, { type: 'init' | 'voice' } | { type: 'stop' }>): void {
		if (this.voiceTesting || this.resettingOutput) { return; }
		if (this.keyboardOutputMode === 'nanodrive8') { this.nanodrive.note(command); }
		else { this.emulation?.note(command); }
	}

	private setVoiceTesting(playing: boolean, error = false): void {
		const wasPlaying = this.voiceTesting;
		this.voiceTesting = playing;
		this.voiceTestVoice = playing ? JSON.stringify(this.snapshot.voice) : '';
		if (playing && this.voiceTestSource === 'selection') {
			if (this.pendingSelectionState) {
				this.postResetMmlState = this.pendingSelectionState.next;
				this.pendingSelectionState.committed = true;
			}
			if (!this.selectionTraceStarted && this.selectionTrace) {
				this.selectionTraceStarted = true;
				void this.selectionPlaybackSources?.start(this.selectionTrace.document, false,
					this.selectionTrace.source, this.selectionTrace.documentOffsets);
			}
			if (!wasPlaying) {
				this.selectionPlaybackSamples = 0;
				void this.selectionPlaybackSources?.setPosition(0);
			}
			if (this.keyboardOutputMode === 'nanodrive8' && !this.selectionPlaybackTimer) {
				this.selectionPlaybackStartedAt = performance.now();
				this.selectionPlaybackTimer = setInterval(() => {
					void this.selectionPlaybackSources?.setPosition((performance.now() - this.selectionPlaybackStartedAt) / 1000);
				}, 33);
			}
		} else if (playing && this.pendingInputState) {
			this.postResetMmlState = this.pendingInputState.next;
			this.pendingInputState.committed = true;
		} else if (!playing) {
			if (error && this.pendingSelectionState?.committed) {
				this.postResetMmlState = this.pendingSelectionState.previous;
			}
			if (error && this.pendingInputState?.committed) {
				this.postResetMmlState = this.pendingInputState.previous;
			}
			this.pendingSelectionState = undefined;
			this.pendingInputState = undefined;
			clearInterval(this.selectionPlaybackTimer); this.selectionPlaybackTimer = undefined;
			this.selectionTraceStarted = false;
			this.selectionPlaybackSources?.stop();
		}
		if (error) {
			const message = this.voiceTestSource === 'selection'
				? 'FM Voice selection playback failed.'
				: 'FM Voice Chip State MML playback failed.';
			void window.showErrorMessage(message);
		}
		void this.view?.webview.postMessage({ type: 'voiceTest', id: this.outputId, playing, error });
	}

	private async voiceTestAction(message: {
		id: unknown; action: unknown; mml: unknown; tempo?: unknown; length?: unknown; octave?: unknown;
		volume?: unknown; gate?: unknown; pan?: unknown
	}): Promise<void> {
		if (message.id !== this.outputId) { return; }
		if (message.action === 'stop') {
			this.emulation?.stopVoiceTest(); await this.nanodrive.stopVoiceTest(); return;
		}
		const selection = message.action === 'playSelection';
		this.voiceTestSource = selection ? 'selection' : 'input';
		if ((!selection && message.action !== 'play') || !workspace.isTrusted || !this.snapshot.voice || this.snapshot.error
			|| typeof message.mml !== 'string' || !message.mml.trim() || message.mml.length > 8192
			|| !selection && /[\r\n]/.test(message.mml)) {
			this.pendingSelectionState = undefined;
			this.pendingInputState = undefined;
			this.setVoiceTesting(false, true); return;
		}
		this.pendingSelectionState = undefined;
		this.pendingInputState = undefined;
		const editor = window.activeTextEditor;
		const selectionMatchesEditor = selection && editor?.document.languageId === 'mmlx'
			&& !editor.selection.isEmpty && editor.document.getText(editor.selection) === message.mml;
		let inheritedState = this.postResetMmlState ?? {};
		let selectionState: MmlPlaybackStateScan | null = null;
		if (selection) {
			if (this.postResetMmlState === undefined && selectionMatchesEditor && editor) {
				try {
					const source = editor.document.getText();
					const offset = editor.document.offsetAt(editor.selection.start);
					const before = await this.requestPlaybackState(source, offset);
					if (before) { inheritedState = before.state; }
					else { this.playbackLog?.appendLine('Could not parse MML before the selection; playback will use default state.'); }
				} catch (error) {
					this.playbackLog?.appendLine(`Could not read MML state before the selection: ${String(error)}`);
				}
			}
			if (selectionMatchesEditor || this.postResetMmlState !== undefined) {
				try {
					selectionState = await this.requestPlaybackState(message.mml, message.mml.length, inheritedState);
					if (!selectionState) {
						this.playbackLog?.appendLine('Could not parse selected MML state; playback will continue without state tracing.');
					}
				} catch (error) {
					this.playbackLog?.appendLine(`Could not read selected MML state: ${String(error)}`);
				}
			}
			if (this.postResetMmlState !== undefined && selectionState) {
				this.pendingSelectionState = {
					previous: this.postResetMmlState,
					next: selectionState.state,
					committed: false
				};
			}
			if (selectionMatchesEditor && editor && selectionState) {
				const trace = selectionTraceSource(message.mml, inheritedState, selectionState,
					editor.document.offsetAt(editor.selection.start));
				this.selectionTrace = { document: editor.document, source: trace.source, documentOffsets: trace.documentOffsets };
				this.selectionTraceStarted = false;
				this.selectionPlaybackSamples = 0;
			} else { this.selectionTrace = undefined; this.selectionPlaybackSources?.stop(); }
		} else {
			this.selectionTrace = undefined;
			this.selectionPlaybackSources?.stop();
			try {
				const inputMml = /^[A-H](?:\s|$)/.test(message.mml.trimStart()) ? message.mml : `A ${message.mml}`;
				const inputState = await this.requestPlaybackState(inputMml, inputMml.length, this.postResetMmlState ?? {});
				if (!inputState) {
					this.playbackLog?.appendLine('Could not parse Chip State MML state; playback will continue without state tracking.');
				} else if (this.postResetMmlState !== undefined || inputState.hasTempo || inputState.hasLength
					|| inputState.hasOctave || inputState.hasVolume || inputState.hasGate || inputState.hasPan || inputState.hasOpmLfo) {
					this.pendingInputState = {
						previous: this.postResetMmlState,
						next: inputState.state,
						committed: false
					};
				}
			} catch (error) {
				this.playbackLog?.appendLine(`Could not read Chip State MML state: ${String(error)}`);
			}
		}
		if (message.id !== this.outputId) {
			this.pendingSelectionState = undefined;
			this.pendingInputState = undefined;
			return;
		}
		this.voiceTestVoice = JSON.stringify(this.snapshot.voice);
		if (this.keyboardOutputMode === 'nanodrive8' && this.nanodrive.outputState.connected) {
			await this.nanodrive.startVoiceTest(message.mml, this.snapshot.voice, inheritedState.tempo, selection,
				inheritedState.length, inheritedState.octave, inheritedState.volume, inheritedState.gate,
				inheritedState.pan, inheritedState.opmLfo);
		} else if (this.keyboardOutputMode === 'emulation' && this.emulationConnected) {
			this.emulation?.startVoiceTest(message.mml, this.snapshot.voice, inheritedState.tempo, selection,
				inheritedState.length, inheritedState.octave, inheritedState.volume, inheritedState.gate,
				inheritedState.pan, inheritedState.opmLfo);
		} else { this.setVoiceTesting(false); }
	}

	private sendPlayback(): void {
		this.reportPlaybackError(this.playbackState.error);
		const document = this.playbackDocument;
		void this.view?.webview.postMessage({ type: 'playback', id: this.playbackId,
			available: !!document && !document.isClosed && workspace.isTrusted && (!!this.playback || this.nanodriveAvailable),
			mode: this.playbackMode, busy: this.nanodrive.playbackState.busy,
			document: document?.uri.toString() ?? '', source: document ? basename(document.fileName) : '',
			timelineOffset: document && this.starterDocuments.has(document) ? 1 : 0,
			...this.playbackState });
	}

	private updatePlaybackTimeline(): void {
		const document = this.playbackDocument;
		const changed = document !== this.playbackTimelineDocument;
		this.playbackTimelineDocument = document;
		if (changed) { void this.view?.webview.postMessage({ type: 'playbackTimelineReset' }); }
		this.playbackTimeline?.setSource(
			document && !document.isClosed && workspace.isTrusted ? document.getText() : undefined,
			!changed
		);
	}

	private sendPlaybackCursor(editor: TextEditor | undefined): void {
		const document = editor?.document;
		if (!editor || !document || document !== this.playbackDocument || document.languageId !== 'mmlx'
			|| this.playbackState.playing || this.playbackState.loading) { return; }
		if (this.initialPlaybackCursor?.document === document) {
			if (editor.selection.active.isEqual(this.initialPlaybackCursor.position)) { return; }
			this.initialPlaybackCursor = undefined;
		}
		const sourceOffset = new TextEncoder().encode(document.getText().slice(0, document.offsetAt(editor.selection.active))).length;
		void this.view?.webview.postMessage({
			type: 'playbackCursor', document: document.uri.toString(), version: document.version, sourceOffset
		});
	}

	private async navigatePlaybackTimeline(message: { document?: unknown; version?: unknown; sourceOffset?: unknown }): Promise<void> {
		const document = this.playbackDocument;
		if (!workspace.isTrusted || !document || document.isClosed || message.document !== document.uri.toString()
			|| message.version !== document.version || typeof message.sourceOffset !== 'number'
			|| !Number.isSafeInteger(message.sourceOffset)) { return; }
		const offset = utf16OffsetAtUtf8Byte(document.getText(), message.sourceOffset);
		if (offset === undefined) { return; }
		try {
			const editor = await window.showTextDocument(document, { preserveFocus: false });
			const position = document.positionAt(offset);
			editor.selection = new Selection(position, position);
			editor.revealRange(new Range(position, position), TextEditorRevealType.InCenterIfOutsideViewport);
		} catch (failure) {
			const detail = failure instanceof Error ? failure.message : String(failure);
			this.playbackLog?.appendLine(`${new Date().toISOString()} Timeline navigation failed: ${detail}`);
			void window.showErrorMessage(`Could not navigate to the MML source: ${detail}`);
		}
	}

	private stopPlayback(reset = true, error = ''): void {
		this.browserPlayback = false; this.browserPdxLoader = undefined;
		this.playbackSources?.stop();
		this.playbackState.playing = false;
		this.playbackState.paused = false;
		this.playbackState.loading = false;
		this.playbackState.finished = false;
		this.playbackState.error = error;
		if (reset) { this.playbackState.position = 0; }
		this.playback?.disconnect(error);
		void this.nanodrive.stopPlayback(error);
		const editor = window.activeTextEditor;
		const activeDocument = editor?.document;
		const document = activeDocument?.languageId === 'mmlx' && !activeDocument.isClosed ? activeDocument : undefined;
		if (!document || document !== this.playbackDocument) {
			this.initialPlaybackCursor = document && editor ? { document, position: editor.selection.active } : undefined;
		}
		this.playbackDocument = document;
		this.updatePlaybackTimeline();
		this.sendPlayback();
		this.sendPlaybackCursor(editor);
	}

	private async playbackAction(message: { action?: unknown; mode?: unknown; id?: unknown; document?: unknown; sampleRate?: unknown; browser?: unknown; looped?: unknown; volume?: unknown; muted?: unknown; position?: unknown; error?: unknown }): Promise<void> {
		if (!Number.isSafeInteger(message.id)) { return; }
		try {
		if (message.action === 'play' || message.action === 'playFromCursor') {
			const document = this.playbackDocument;
			const hardware = message.mode === 'nanodrive8';
			if (!document || document.isClosed || message.document !== document.uri.toString() || !workspace.isTrusted
				|| (hardware ? !this.nanodriveAvailable || !this.nanodrive.state.connected : !this.playback) || this.nanodrive.playbackState.busy
				|| (hardware && message.action === 'playFromCursor')) {
				this.sendPlayback(); return;
			}
			const editor = this.editor;
			if (message.action === 'playFromCursor' && editor?.document !== document) { this.sendPlayback(); return; }
			const source = document.getText();
			const cursor = message.action === 'playFromCursor' && editor
				? new TextEncoder().encode(source.slice(0, document.offsetAt(editor.selection.active))).length : undefined;
			this.playbackId = message.id as number;
			this.playbackMode = hardware ? 'nanodrive8' : 'emulation';
			this.browserPlayback = !hardware && message.browser === true;
			this.reportPlaybackError('');
			if (this.browserPlayback) { this.playbackConnected = false; }
			this.playbackMuted = Number.isInteger(message.muted) && (message.muted as number) >= 0 && (message.muted as number) <= 511 ? message.muted as number : 0;
			this.playbackState = { playing: false, paused: false, loading: true, position: 0, finished: false, error: '' };
			const folder = workspace.getWorkspaceFolder(document.uri);
			const configuration = workspace.getConfiguration('mmlx', folder?.uri);
			const adpcmMode = configuration.get<NanoDriveAdpcmMode>('build.adpcmMode', 'resample');
			const configured = configuration.get<string>('build.pdx', '');
			const loadPdx = async (name: string) => workspace.fs.readFile(configured ? resolveUri(configured, folder) : await findPdx(document.uri, name));
			void this.playbackSources?.start(document, message.looped === true);
			if (hardware) {
				if (typeof message.volume === 'number' && Number.isFinite(message.volume) && message.volume >= 0 && message.volume <= 1) {
					void this.nanodrive.setVolume(message.volume);
				}
				this.playback?.disconnect();
				await this.nanodrive.setMuted(this.playbackMuted);
				await this.nanodrive.startPlayback(source, message.looped === true, loadPdx, { adpcmMode, pdxConfigured: configured.length > 0 });
			} else if (message.browser === true) {
				this.playback?.disconnect();
				if (!Number.isInteger(message.sampleRate) || (message.sampleRate as number) < 8000 || (message.sampleRate as number) > 192000
					|| Buffer.byteLength(JSON.stringify({ source })) >= 2 * 1024 * 1024) { this.stopPlayback(true, 'Invalid playback parameters.'); return; }
				this.browserPlayback = true; this.browserPdxLoader = loadPdx;
				this.playbackState = { playing: false, paused: false, loading: true, position: 0, finished: false, error: '' };
				this.sendPlayback();
				void this.view?.webview.postMessage({ type: 'browserPlaybackInit', id: this.playbackId, sampleRate: message.sampleRate,
					wasm: this.view.webview.asWebviewUri(Uri.joinPath(this.context.extensionUri, 'server', 'target', 'wasm32-wasip1', 'release', 'mmlx-emulator.wasm')).toString(),
					options: { source, looped: message.looped === true, cursor, adpcmMode, muted: this.playbackMuted, pdxConfigured: configured.length > 0 } });
			} else { this.browserPlayback = false; await this.playback!.connect(message.sampleRate as number, null, {
				source, looped: message.looped === true, cursor, adpcmMode, muted: this.playbackMuted, pdxConfigured: configured.length > 0, loadPdx
			}); }
		} else if (message.id === this.playbackId) {
			if (message.action === 'stop' || message.action === 'ended') {
				if (message.action === 'stop' && typeof message.position === 'number'
					&& Number.isFinite(message.position) && message.position >= 0) {
					this.playbackState.position = message.position;
				}
				this.stopPlayback(false, typeof message.error === 'string' ? message.error.slice(0, 4096) : '');
			}
			else if (this.playbackMode === 'emulation' && message.action === 'pause' && this.playbackState.playing && !this.playbackState.finished) {
				this.playbackState.playing = false; this.playbackState.paused = true; this.sendPlayback();
			} else if (this.playbackMode === 'emulation' && message.action === 'resume' && this.playbackState.paused && this.playbackConnected) {
				this.playbackState.paused = false; this.playbackState.playing = true; this.sendPlayback();
			}
		}
		} catch (failure) {
			this.stopPlayback(true, failure instanceof Error ? failure.message : String(failure));
		}
	}

	private reportPlaybackError(error: string): void {
		if (!error) {
			this.lastPlaybackError = '';
			return;
		}
		if (error === this.lastPlaybackError) { return; }
		this.lastPlaybackError = error;
		this.playbackLog?.appendLine(`${new Date().toISOString()} Playback error: ${error}`);
		void window.showErrorMessage(`Playback: ${error}`);
	}

	private buildSettingsFolder() {
		const resource = window.activeTextEditor?.document.uri ?? this.editor?.document.uri;
		return (resource ? workspace.getWorkspaceFolder(resource) : undefined) ?? workspace.workspaceFolders?.[0];
	}

	private clearSettingsErrorNotification(source: string): void {
		this.settingsErrorNotifications.delete(source);
	}

	private notifySettingsError(source: string, label: string, message: string): void {
		if (!message || this.settingsErrorNotifications.get(source) === message) { return; }
		this.settingsErrorNotifications.set(source, message);
		void window.showErrorMessage(`${label}: ${message}`);
	}

	private sendBuildSettings(error = ''): void {
		const folder = this.buildSettingsFolder();
		const configuration = workspace.getConfiguration('mmlx', folder?.uri);
		const values = Object.fromEntries(Object.entries(buildSettingsDefaults)
			.map(([key, fallback]) => [key, configuration.get(`build.${key}`, fallback)]));
		void this.view?.webview.postMessage({ type: 'buildSettings', values, mcpEnabled: this.mcpServer?.enabled ?? false,
			mcpSupported: !!this.mcpServer, mcpEditable: !this.savingSettings, folder: folder?.uri.toString() ?? '',
			editable: !!folder && !this.savingSettings, saving: this.savingSettings,
			error: error || (folder ? '' : 'Open a workspace folder to edit build settings.') });
	}

	private async updateBuildSetting(message: { folder?: unknown; key?: unknown; value?: unknown }): Promise<void> {
		const folder = this.buildSettingsFolder();
		const { key, value } = message;
		if (!folder || message.folder !== folder.uri.toString() || this.savingSettings) {
			this.sendBuildSettings(); return;
		}
		if (typeof key !== 'string' || !Object.prototype.hasOwnProperty.call(buildSettingsValidators, key)
			|| !buildSettingsValidators[key as keyof typeof buildSettingsDefaults](value)) {
			this.clearSettingsErrorNotification('build');
			this.notifySettingsError('build', 'Build settings', 'Invalid build setting.');
			this.sendBuildSettings('Invalid build setting.'); return;
		}
		this.clearSettingsErrorNotification('build');
		this.savingSettings = true;
		this.sendBuildSettings();
		this.sendConnectionSettings();
		let error = '';
		try {
			await workspace.getConfiguration('mmlx', folder.uri).update(`build.${key}`, value, ConfigurationTarget.WorkspaceFolder);
		} catch (failure) {
			error = failure instanceof Error ? failure.message : 'Could not save build settings.';
			this.notifySettingsError('build', 'Build settings', error);
		} finally {
			this.savingSettings = false;
			this.sendBuildSettings(error);
			this.sendConnectionSettings();
		}
	}

	private setMcpEnabled(message: { value?: unknown }): void {
		if (this.savingSettings) { this.sendBuildSettings(); return; }
		if (typeof message.value !== 'boolean' || !this.mcpServer) {
			this.clearSettingsErrorNotification('mcp');
			const error = typeof message.value !== 'boolean' ? 'Invalid MCP connection action.'
				: 'MCP server providers are not supported by this VS Code version.';
			this.notifySettingsError('mcp', 'MCP server', error);
			this.sendBuildSettings(error); return;
		}
		this.clearSettingsErrorNotification('mcp');
		this.mcpServer.setEnabled(message.value);
		this.sendBuildSettings();
	}

	private sendConnectionSettings(): void {
		this.sendSerialSettings();
		this.sendMidiSettings();
	}

	private sendSerialSettings(error = ''): void {
		const folder = this.buildSettingsFolder();
		const connection = workspace.getConfiguration('mmlx', folder?.uri).get<string>('serial.connection', '');
		const state = this.nanodrive.state;
		if (state.port && !state.closing && (this.serialFolder !== folder?.uri.toString() || state.port !== connection)) {
			void this.nanodrive.disconnect(); return;
		}
		void this.view?.webview.postMessage({ type: 'serialSettings', connection, ports: this.serialPorts,
			windowsNative: workspace.getConfiguration('mmlx', folder?.uri).get<boolean>('serial.windowsNative', false),
			nativeAvailable: process.platform === 'win32' && process.arch === 'x64',
			folder: folder?.uri.toString() ?? '', editable: !!folder && !this.savingSettings && !this.serialLoading
				&& !state.connected && !state.connecting && !state.closing,
			connected: state.connected, connecting: state.connecting, closing: state.closing, phase: state.phase,
			model: state.model, firmware: state.firmware,
			canConnect: !!folder && workspace.isTrusted && this.nanodriveAvailable && !this.savingSettings && !this.serialLoading
				&& !state.closing && !!connection && this.serialPorts.some(port => port.path === connection),
			saving: this.savingSettings, loading: this.serialLoading,
			error: error || state.error || this.serialError || (folder ? '' : 'Open a workspace folder to edit connection settings.') });
	}

	private async setSerialConnection(message: { folder?: unknown; connected?: unknown }): Promise<void> {
		const folder = this.buildSettingsFolder();
		if (!folder || message.folder !== folder.uri.toString() || typeof message.connected !== 'boolean') {
			this.sendSerialSettings(); return;
		}
		this.clearSettingsErrorNotification('serial');
		if (!message.connected) {
			try { await this.nanodrive.disconnect(); }
			catch (failure) {
				const error = failure instanceof Error ? failure.message : String(failure);
				this.notifySettingsError('serial', 'NanoDrive8', error);
				this.sendSerialSettings(error);
			}
			return;
		}
		const state = this.nanodrive.state;
		if (!workspace.isTrusted || !this.nanodriveAvailable || this.savingSettings || this.serialLoading || state.connected || state.connecting || state.closing) {
			this.sendSerialSettings(); return;
		}
		const connection = workspace.getConfiguration('mmlx', folder.uri).get<string>('serial.connection', '');
		if (!connection || !this.serialPorts.some(port => port.path === connection)) {
			this.notifySettingsError('serial', 'NanoDrive8', 'Select an available NanoDrive8 port.');
			this.sendSerialSettings('Select an available NanoDrive8 port.'); return;
		}
		this.serialFolder = folder.uri.toString();
		try { await this.nanodrive.connect(connection); }
		catch (failure) {
			const error = failure instanceof Error ? failure.message : String(failure);
			this.notifySettingsError('serial', 'NanoDrive8', error);
			this.sendSerialSettings(error);
		}
	}

	private async refreshSerialPorts(): Promise<void> {
		if (this.serialLoading) { this.sendSerialSettings(); return; }
		this.clearSettingsErrorNotification('serial');
		this.serialLoading = true;
		this.serialError = '';
		this.sendSerialSettings();
		try {
			const ports = await this.getSerialPorts();
			this.serialPorts = [...new Map(ports.filter(port => port.path.trim()).map(port => [port.path, port])).values()]
				.sort((first, second) => first.path.localeCompare(second.path, undefined, { numeric: true }));
			if (this.nanodrive.state.port && !this.serialPorts.some(port => port.path === this.nanodrive.state.port)) {
				await this.nanodrive.disconnect('NanoDrive8 port is no longer available.');
			}
		} catch (failure) {
			this.serialPorts = [];
			this.serialError = failure instanceof Error ? failure.message : 'Could not list serial ports.';
			this.notifySettingsError('serial', 'NanoDrive8', this.serialError);
		} finally {
			this.serialLoading = false;
			this.sendSerialSettings();
		}
	}

	private async updateSerialConnection(message: { folder?: unknown; value?: unknown }, native = false): Promise<void> {
		const folder = this.buildSettingsFolder();
		const state = this.nanodrive.state;
		if (!folder || message.folder !== folder.uri.toString() || this.savingSettings || this.serialLoading
			|| state.connected || state.connecting || state.closing) {
			this.sendSerialSettings(); return;
		}
		this.clearSettingsErrorNotification('serial');
		if (native ? typeof message.value !== 'boolean' || (message.value && (process.platform !== 'win32' || process.arch !== 'x64'))
			: typeof message.value !== 'string' || (message.value !== '' && !this.serialPorts.some(port => port.path === message.value))) {
			const error = native ? 'Windows native requires Windows x64 and a boolean setting.' : 'Invalid serial port.';
			this.notifySettingsError('serial', 'NanoDrive8 settings', error);
			this.sendSerialSettings(error); return;
		}
		this.savingSettings = true;
		this.sendBuildSettings();
		this.sendConnectionSettings();
		let error = '';
		try {
			await workspace.getConfiguration('mmlx', folder.uri).update(native ? 'serial.windowsNative' : 'serial.connection', message.value, ConfigurationTarget.WorkspaceFolder);
		} catch (failure) {
			error = failure instanceof Error ? failure.message : 'Could not save connection settings.';
			this.notifySettingsError('serial', 'NanoDrive8 settings', error);
		} finally {
			this.savingSettings = false;
			this.sendBuildSettings();
			this.sendSerialSettings(error);
			this.sendMidiSettings();
		}
	}

	private updateConnectionMarker(): void {
		if (!this.view) { return; }
		const connections = [];
		if (this.emulationConnected) { connections.push('YM2151 (ymfm)'); }
		if (this.playbackConnected) { connections.push('Playback (ymfm)'); }
		if (this.nanodrive.state.connected) { connections.push('NanoDrive8'); }
		if (this.midiInput.state.connected) { connections.push('MIDI-IN'); }
		this.view.title = connections.length ? 'mmlx [Connected]' : 'mmlx';
		this.view.badge = connections.length ? { value: connections.length, tooltip: `Connected: ${connections.join(', ')}` } : undefined;
	}

	private sendMidiSettings(error = ''): void {
		this.updateConnectionMarker();
		const folder = this.buildSettingsFolder();
		const connection = workspace.getConfiguration('mmlx', folder?.uri).get<string>('midi.input', '');
		const state = this.midiInput.state;
		if (state.port && (this.midiFolder !== folder?.uri.toString() || state.port !== connection)) {
			this.midiInput.disconnect(); return;
		}
		void this.view?.webview.postMessage({ type: 'midiSettings', connection, ports: this.midiPorts,
			folder: folder?.uri.toString() ?? '', editable: !!folder && !this.savingSettings && !this.midiLoading
				&& !state.connected && !state.connecting,
			connected: state.connected, connecting: state.connecting,
			canConnect: !!folder && workspace.isTrusted && !this.savingSettings && !this.midiLoading
				&& !!connection && this.midiPorts.includes(connection),
			saving: this.savingSettings, loading: this.midiLoading,
			error: error || state.error || this.midiError || (folder ? '' : 'Open a workspace folder to edit connection settings.') });
	}

	private async setMidiInputConnection(message: { folder?: unknown; connected?: unknown }): Promise<void> {
		const folder = this.buildSettingsFolder();
		if (!folder || message.folder !== folder.uri.toString() || typeof message.connected !== 'boolean') {
			this.sendMidiSettings(); return;
		}
		this.clearSettingsErrorNotification('midi');
		if (!message.connected) { this.midiInput.disconnect(); return; }
		const connection = workspace.getConfiguration('mmlx', folder.uri).get<string>('midi.input', '');
		if (!workspace.isTrusted || this.savingSettings || this.midiLoading || this.midiInput.state.connecting
			|| this.midiInput.state.connected) { this.sendMidiSettings(); return; }
		if (!connection || !this.midiPorts.includes(connection)) {
			this.notifySettingsError('midi', 'MIDI input', 'Select an available MIDI input port.');
			this.sendMidiSettings('Select an available MIDI input port.'); return;
		}
		this.midiFolder = folder.uri.toString();
		try { await this.midiInput.connect(connection); }
		catch (failure) {
			const error = failure instanceof Error ? failure.message : String(failure);
			this.notifySettingsError('midi', 'MIDI input', error);
			this.sendMidiSettings(error);
		}
	}

	private async refreshMidiInputPorts(): Promise<void> {
		if (this.midiLoading) { this.sendMidiSettings(); return; }
		this.clearSettingsErrorNotification('midi');
		this.midiLoading = true;
		this.midiError = '';
		this.sendMidiSettings();
		try {
			this.midiPorts = [...new Set((await this.getMidiInputPorts()).filter(port => port.trim()))]
				.sort((first, second) => first.localeCompare(second, undefined, { numeric: true }));
			if (this.midiInput.state.connected && !this.midiPorts.includes(this.midiInput.state.port)) {
				this.midiInput.disconnect('MIDI input port is no longer available.');
			}
		} catch (failure) {
			this.midiPorts = [];
			this.midiError = failure instanceof Error ? failure.message : 'Could not list MIDI input ports.';
			this.notifySettingsError('midi', 'MIDI input', this.midiError);
		} finally {
			this.midiLoading = false;
			this.sendMidiSettings();
		}
	}

	private async updateMidiInput(message: { folder?: unknown; value?: unknown }): Promise<void> {
		const folder = this.buildSettingsFolder();
		if (!folder || message.folder !== folder.uri.toString() || this.savingSettings || this.midiLoading
			|| this.midiInput.state.connected || this.midiInput.state.connecting) {
			this.sendMidiSettings(); return;
		}
		this.clearSettingsErrorNotification('midi');
		if (typeof message.value !== 'string' || (message.value !== '' && !this.midiPorts.includes(message.value))) {
			this.notifySettingsError('midi', 'MIDI input settings', 'Invalid MIDI input port.');
			this.sendMidiSettings('Invalid MIDI input port.'); return;
		}
		this.savingSettings = true;
		this.sendBuildSettings();
		this.sendConnectionSettings();
		let error = '';
		try {
			await workspace.getConfiguration('mmlx', folder.uri).update('midi.input', message.value, ConfigurationTarget.WorkspaceFolder);
		} catch (failure) {
			error = failure instanceof Error ? failure.message : 'Could not save MIDI input settings.';
			this.notifySettingsError('midi', 'MIDI input settings', error);
		} finally {
			this.savingSettings = false;
			this.sendBuildSettings();
			this.sendSerialSettings();
			this.sendMidiSettings(error);
		}
	}

	private follow(editor: TextEditor | undefined): void {
		this.sendEditorSelection(window.activeTextEditor);
		const document = editor?.document.languageId === 'mmlx' ? editor.document : undefined;
		if (document !== this.playbackDocument && !this.playbackState.playing && !this.playbackState.paused && !this.playbackState.loading) {
			this.stopPlayback();
		}
		if (editor?.document.languageId !== 'mmlx') { return; }
		this.editor = editor;
		this.sendPlaybackCursor(editor);
		const target = this.editTarget;
		const range = target?.voice.range;
		if (target && range && !this.editing && !this.snapshot.retained && !this.snapshot.error
			&& target.document === editor.document && target.version === editor.document.version
			&& this.getClient()?.isRunning()
			&& editor.selection.active.isAfterOrEqual(new Position(range.start.line, range.start.character))
			&& editor.selection.active.isBefore(new Position(range.end.line, range.end.character))) {
			return;
		}
		this.schedule();
	}

	private async requestPlaybackState(
		source: string, offset: number, initialState: MmlPlaybackState = {}
	): Promise<MmlPlaybackStateScan | null> {
		const client = this.getClient();
		if (!client?.isRunning()) { throw new Error('mmlx language server is not running.'); }
		return requestMmlPlaybackState(client, source, offset, initialState);
	}

	private sendEditorSelection(editor: TextEditor | undefined): void {
		const request = ++this.selectionStateRequest;
		const validEditor = editor?.document.languageId === 'mmlx' && !editor.selection.isEmpty;
		const selection = validEditor ? editor.document.getText(editor.selection) : '';
		const hasSelection = Boolean(validEditor && selection.trim());
		const tooLong = selection.length > 8192;
		const post = (state: MmlPlaybackState = {}) => {
			if (request === this.selectionStateRequest) {
				void this.view?.webview.postMessage({ type: 'editorSelection',
					mml: tooLong ? '' : selection, ...state, tooLong, hasSelection });
			}
		};
		if (!validEditor || tooLong || this.postResetMmlState !== undefined) {
			post(this.postResetMmlState);
			return;
		}
		const document = editor.document;
		const version = document.version;
		const source = document.getText();
		const offset = document.offsetAt(editor.selection.start);
		void this.requestPlaybackState(source, offset).then(scan => {
			if (request !== this.selectionStateRequest || document.isClosed || document.version !== version
				|| window.activeTextEditor?.document !== document
				|| window.activeTextEditor.document.getText(window.activeTextEditor.selection) !== selection) { return; }
			if (!scan) { this.playbackLog?.appendLine('Could not parse MML before the selection; inherited state is unavailable.'); }
			post(scan?.state);
		}).catch(error => {
			if (request === this.selectionStateRequest) {
				this.playbackLog?.appendLine(`Could not read MML state before the selection: ${String(error)}`);
				post();
			}
		});
	}

	async playEditorSelection(): Promise<void> {
		if (this.voiceTesting && this.voiceTestSource === 'selection') {
			await this.voiceTestAction({ id: this.outputId, action: 'stop', mml: '' });
			return;
		}
		const editor = window.activeTextEditor;
		const connected = this.keyboardOutputMode === 'emulation' ? this.emulationConnected
			: this.keyboardOutputMode === 'nanodrive8' && this.nanodrive.outputState.connected;
		if (!editor || editor.document.languageId !== 'mmlx' || editor.selection.isEmpty
			|| !workspace.isTrusted || !connected || this.voiceTesting || this.resettingOutput
			|| !this.snapshot.voice || this.snapshot.error) { return; }
		const mml = editor.document.getText(editor.selection);
		if (!mml.trim() || mml.length > 8192) { return; }
		await this.voiceTestAction({ id: this.outputId, action: 'playSelection', mml });
	}

	playbackShortcut(action: 'play' | 'playFromCursor'): void {
		if (this.view && this.webviewReady) {
			void this.view.webview.postMessage({ type: 'playbackShortcut', action });
			return;
		}
		const editor = window.activeTextEditor;
		if (editor?.document.languageId === 'mmlx') { this.follow(editor); }
		this.pendingPlaybackShortcut = action;
		void commands.executeCommand('mmlx.voice.focus').then(undefined, failure => {
			if (this.pendingPlaybackShortcut === action) { this.pendingPlaybackShortcut = undefined; }
			void window.showErrorMessage(`Could not open the Playback panel: ${failure instanceof Error ? failure.message : String(failure)}`);
		});
	}

	stopPlaybackCommand(): void {
		this.pendingPlaybackShortcut = undefined;
		if (this.view && this.webviewReady) {
			void this.view.webview.postMessage({ type: 'playbackShortcut', action: 'stop' });
			return;
		}
		this.stopPlayback(false);
	}

	private schedule(): void {
		clearTimeout(this.timer);
		this.editTarget = undefined;
		this.send();
		const sequence = ++this.sequence;
		this.timer = setTimeout(() => { void this.update(sequence); }, 80);
	}

	toggleVoiceLock(): void {
		if (!this.snapshot.voice || this.snapshot.error) { return; }
		this.voiceLocked = !this.voiceLocked;
		if (this.voiceLocked) {
			clearTimeout(this.timer); this.timer = undefined;
			this.sequence++;
			this.editTarget = undefined;
			this.snapshot = { ...this.snapshot, retained: true };
			this.send();
			return;
		}
		this.snapshot = { ...this.snapshot, retained: false };
		this.schedule();
	}

	private async update(sequence: number, position?: Position): Promise<void> {
		if (this.voiceLocked) { return; }
		const editor = this.editor;
		const client = this.getClient();
		if (this.editing || !this.view?.visible || !editor || editor.document.languageId !== 'mmlx' || !client?.isRunning()) { return; }
		const document = editor.document;
		const version = document.version;
		try {
			const response = await client.sendRequest<VoiceAtPosition | InvalidVoiceAtPosition | null>('mmlx/voiceAtPosition',
				client.code2ProtocolConverter.asTextDocumentPositionParams(document, position ?? editor.selection.active));
			if (sequence !== this.sequence || document.version !== version || document.isClosed) { return; }
			if (response && 'invalidParameters' in response) {
				this.editTarget = undefined;
				this.snapshot = { voice: null, name: response.name, invalidNumber: response.number,
					source: basename(document.uri.path),
					retained: false, error: false, warning: response.invalidParameters };
				this.send();
				return;
			}
			let voice: VoiceDefinition | null = response;
			if (response) {
				const { name, ...definition } = response;
				voice = definition;
				this.snapshot = { voice, name: typeof name === 'string' ? name : null, invalidNumber: undefined,
					source: basename(document.uri.path), retained: false, error: false, warning: undefined };
			} else {
				this.snapshot = { ...this.snapshot, invalidNumber: undefined,
					retained: this.snapshot.voice !== null, error: false, warning: undefined };
			}
			this.editTarget = voice?.parameterRanges?.length === 47
				? { document, version, token: ++this.editToken, voice } : undefined;
			this.send();
		} catch {
			if (sequence === this.sequence) {
				this.editTarget = undefined;
				this.snapshot = { ...this.snapshot, invalidNumber: undefined,
					retained: this.snapshot.voice !== null, error: true, warning: undefined };
				this.send();
			}
		}
	}

	private async edit(message: { token?: unknown; index?: unknown; value?: unknown; changes?: unknown }): Promise<void> {
		const target = this.editTarget;
		const limits = [31, 31, 31, 15, 15, 127, 3, 15, 7, 3, 1];
		if (!target || this.editing || this.snapshot.retained || this.snapshot.error || !this.view?.visible
			|| message.token !== target.token || target.document.isClosed || target.document.version !== target.version) { this.send(); return; }
		const changes = message.changes === undefined ? [{ index: message.index, value: message.value }] : message.changes;
		if (!Array.isArray(changes) || changes.length === 0 || changes.length > 47) { this.send(); return; }
		const indexes = new Set<number>();
		const replacements: { range: Range; value: number }[] = [];
		for (const entry of changes) {
			if (!entry || typeof entry !== 'object') { this.send(); return; }
			const { index, value } = entry;
			if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= 47 || indexes.has(index)
				|| typeof value !== 'number' || !Number.isInteger(value) || value < 0
				|| value > (index < 44 ? limits[index % 11] : index === 46 ? 15 : 7)) { this.send(); return; }
			indexes.add(index);
			const parameter = target.voice.parameterRanges[index];
			const range = new Range(parameter.start.line, parameter.start.character, parameter.end.line, parameter.end.character);
			const previous = target.document.getText(range);
			if (!/^\d+$/.test(previous)) { this.schedule(); return; }
			if (Number(previous) !== value) { replacements.push({ range, value }); }
		}
		if (replacements.length === 0) { this.send(); return; }
		clearTimeout(this.timer);
		this.sequence++;
		this.editing = true;
		this.editTarget = undefined;
		this.send();
		try {
			const change = new WorkspaceEdit();
			const values = new Map(changes.map(({ index, value }) => [index, String(value)]));
			const alignOperators = [...indexes].some(index => index < 44);
			const parameters = target.voice.parameterRanges.map((parameter, index) => {
				const range = new Range(parameter.start.line, parameter.start.character, parameter.end.line, parameter.end.character);
				const prefix = target.document.lineAt(range.start.line).text.slice(0, range.start.character);
				const padding = prefix.match(/ *$/)?.[0].length ?? 0;
				return { index, range: new Range(range.start.translate(0, -padding), range.end),
					text: ' '.repeat(padding) + target.document.getText(range),
					value: values.get(index) ?? target.document.getText(range) };
			});
			const widths = limits.map((limit, field) => Math.max(String(limit).length,
				...parameters.slice(0, 44).filter(parameter => parameter.index % 11 === field).map(parameter => parameter.text.length)));
			for (const parameter of parameters) {
				if (parameter.index < 44 ? !alignOperators : !indexes.has(parameter.index)) { continue; }
				const width = parameter.index < 44 ? widths[parameter.index % 11]
					: Math.max(parameter.text.length, String(parameter.index === 46 ? 15 : 7).length);
				const text = parameter.value.padStart(width);
				if (text !== parameter.text) { change.replace(target.document.uri, parameter.range, text); }
			}
			if (!await workspace.applyEdit(change)) { throw new Error('Voice edit was not applied'); }
		} catch {
			this.snapshot = { ...this.snapshot, error: true };
			this.send();
		} finally {
			this.editing = false;
			clearTimeout(this.timer);
			if (this.editor?.document === target.document && !target.document.isClosed) {
				await this.update(++this.sequence, new Position(target.voice.position.line, target.voice.position.character));
			} else { this.schedule(); }
		}
	}

	private send(): void {
		if (this.voiceTesting && (this.snapshot.error || this.voiceTestVoice !== JSON.stringify(this.snapshot.voice))) {
			this.emulation?.stopVoiceTest(); void this.nanodrive.stopVoiceTest();
		}
		if (!this.snapshot.error) { this.emulation?.setVoice(this.snapshot.voice); this.nanodrive.setVoice(this.snapshot.voice); }
		const target = this.editTarget;
		const editable = !!target && !this.editing && !this.snapshot.retained && !this.snapshot.error
			&& !target.document.isClosed && target.document.version === target.version;
		void this.view?.webview.postMessage({ type: 'voice', ...this.snapshot, editing: this.editing,
			editable, editToken: editable ? target.token : null, locked: this.voiceLocked });
	}

	async disconnectNanoDrive(): Promise<void> {
		await this.nanodrive.disconnect();
		await this.nanodriveWorker?.dispose();
	}

	dispose(): void {
		clearInterval(this.selectionPlaybackTimer); this.selectionPlaybackSources?.dispose(); this.playbackSources?.dispose();
		this.playbackTimeline?.dispose();
		this.view = undefined;
		if (this.nanodrive instanceof NanoDriveThreadClient) { void this.nanodrive.dispose(); }
		else { void this.disconnectNanoDrive(); }
		this.emulation?.dispose();
		this.playback?.dispose();
		this.midiInput.disconnect();
		clearTimeout(this.timer);
		clearTimeout(this.bendTimer);
		this.pendingBends.clear();
		this.sequence++;
		this.editTarget = undefined;
	}
}