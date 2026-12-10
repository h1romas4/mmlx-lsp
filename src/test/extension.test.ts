import * as assert from 'assert';
import * as path from 'node:path';
import { EventEmitter as NodeEventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { fork, execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import * as vscode from 'vscode';
import { Wasm } from '@vscode/wasm-wasi/v1';
import { createUriConverters } from '@vscode/wasm-wasi-lsp';
import type { LanguageClient } from 'vscode-languageclient/node';
import { BuildTerminal, buildErrorLinkProvider } from '../tasks';
import { listMidiInputPorts, VoiceViewProvider } from '../voiceView';
import { MidiInputConnection } from '../midiInput';
import { EmulationSession, type EmulationState, type PlaybackProgress } from '../emulation';
import type { FmKeyEvent } from '../emulationProtocol';
import { NanoDriveWorker } from '../nanodriveWorker';
import { NanoDriveRuntime } from '../nanodriveRuntime';
import { NanoDriveThreadClient, type NanoDriveThreadEvent } from '../nanodriveThreadClient';
import { PlaybackSourceTracker, PlaybackTimelineTracker, selectionTraceSource, type PlaybackTimelineEvent } from '../playbackSource';
import { requestMmlPlaybackState, type MmlPlaybackStateScan } from '../mmlPlaybackState';
import { registerStepifySelectionCommand } from '../stepify';
import { registerTrackLengthHover } from '../trackLengthHover';
import { WasiMcpHttpBridge } from '../mcpServer';
import type { NanoDriveConnection } from '../nanodrive';
import { Port as NanoDriveTestPort, codec as nanoDriveTestCodec } from './nanodrive.test';

const playbackSource = '@1 = {\n' + '31,0,0,15,0,32,0,1,0,0,0,\n'.repeat(4) + '7,0,15\n}\nA t120 @1 o4 l8 cdef\n';
const lfoSelection = 'A @t199@3v15MD1MP2,6,2q8\nA r4o6d4.<f+4&f+8 r4>g4.a4&a8 r4b4.<c+4. e8f4g4&g4@0v11a16b16 d2';
const lfoSelectionState = { tempo: '@t199', volume: ['v11'], gate: 'q8', octave: 5 };
const firstStatefulLine = 'B v15t80o3l16q8 ab>cd eede8ede4 e8e8d4.dd2';
const secondStatefulLine = 'B cc<b>c& c8<b>c4c8c8 f4&f8q4g8re8rq8e4';

function playbackStateScan(
	state: MmlPlaybackStateScan['state'],
	flags: Partial<Omit<MmlPlaybackStateScan, 'state'>> = {}
): MmlPlaybackStateScan {
	return { state, hasTempo: false, hasLength: false, hasOctave: false, hasVolume: false, hasGate: false,
		hasPan: false, hasOpmLfo: false, ...flags };
}

function pcm16MonoWav(samples: number[]): Uint8Array {
	const dataLength = samples.length * 2;
	const bytes = Buffer.alloc(44 + dataLength);
	bytes.write('RIFF', 0, 'ascii');
	bytes.writeUInt32LE(bytes.length - 8, 4);
	bytes.write('WAVEfmt ', 8, 'ascii');
	bytes.writeUInt32LE(16, 16);
	bytes.writeUInt16LE(1, 20);
	bytes.writeUInt16LE(1, 22);
	bytes.writeUInt32LE(15625, 24);
	bytes.writeUInt32LE(31250, 28);
	bytes.writeUInt16LE(2, 32);
	bytes.writeUInt16LE(16, 34);
	bytes.write('data', 36, 'ascii');
	bytes.writeUInt32LE(dataLength, 40);
	samples.forEach((sample, index) => bytes.writeInt16LE(sample, 44 + index * 2));
	return bytes;
}

function observeBuilds(uri: vscode.Uri) {
	const active = new Set<vscode.TaskExecution>();
	const changed = new vscode.EventEmitter<void>();
	const exits: (number | undefined)[] = [];
	const definitions: vscode.TaskDefinition[] = [];
	let started = 0;
	let maxActive = 0;
	const matches = (execution: vscode.TaskExecution) => execution.task.definition.type === 'mmlx'
		&& [uri.toString(), uri.fsPath].includes(execution.task.definition.input);
	const subscriptions = [
		vscode.tasks.onDidStartTask(event => {
			if (matches(event.execution)) {
				started++;
				definitions.push(event.execution.task.definition);
				active.add(event.execution);
				maxActive = Math.max(maxActive, active.size);
				changed.fire();
			}
		}),
		vscode.tasks.onDidEndTaskProcess(event => {
			if (matches(event.execution)) { exits.push(event.exitCode); changed.fire(); }
		}),
		vscode.tasks.onDidEndTask(event => {
			if (matches(event.execution)) { active.delete(event.execution); changed.fire(); }
		})
	];
	return {
		get started() { return started; },
		get maxActive() { return maxActive; },
		exits,
		definitions,
		waitFor(count: number, milliseconds = 30000): Promise<void> {
			if (exits.length >= count && active.size === 0) { return Promise.resolve(); }
			return new Promise((resolve, reject) => {
				const subscription = changed.event(() => {
					if (exits.length >= count && active.size === 0) {
						clearTimeout(timeout);
						subscription.dispose();
						resolve();
					}
				});
				const timeout = setTimeout(() => {
					subscription.dispose();
					reject(new Error(`Timed out waiting for ${count} builds`));
				}, milliseconds);
			});
		},
		dispose(): void {
			for (const subscription of subscriptions) { subscription.dispose(); }
			changed.dispose();
		}
	};
}

async function editSource(document: vscode.TextDocument, source: string): Promise<void> {
	const edit = new vscode.WorkspaceEdit();
	edit.replace(document.uri, new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length)), source);
	assert.ok(await vscode.workspace.applyEdit(edit));
}

async function runBuildTerminal(
	definition: ConstructorParameters<typeof BuildTerminal>[2], cancel: boolean | ((output: string) => boolean) = false
): Promise<{ code: number; output: string; links: ReturnType<BuildTerminal['errorLinks']> }> {
	const extension = vscode.extensions.all.find(extension => extension.packageJSON.name === 'mmlx-lsp');
	assert.ok(extension);
	await extension.activate();
	const diagnostics = vscode.languages.createDiagnosticCollection('mmlx build log test');
	const terminal = new BuildTerminal(extension.extensionUri, await Wasm.load(), definition,
		vscode.workspace.getWorkspaceFolder(vscode.Uri.file(definition.input)), diagnostics, () => undefined);
	let output = '';
	const subscription = terminal.onDidWrite(data => {
		output += data;
		if (typeof cancel === 'function' && cancel(data)) { terminal.close(); }
	});
	let timeout: ReturnType<typeof setTimeout> | undefined;
	let closeSubscription: vscode.Disposable | undefined;
	try {
		const code = await new Promise<number>((resolve, reject) => {
			timeout = setTimeout(() => { reject(new Error('Build terminal timed out')); terminal.close(); }, 30000);
			closeSubscription = terminal.onDidClose(resolve);
			terminal.open();
			if (cancel === true) { terminal.close(); }
		});
		const lines = output.replace(/\x1b\[[0-9;]*m/g, '').split('\r\n');
		return { code, output, links: lines.flatMap(line => terminal.errorLinks(line)) };
	} finally {
		clearTimeout(timeout);
		closeSubscription?.dispose();
		subscription.dispose();
		diagnostics.dispose();
		terminal.close();
	}
}

async function runBuildTask(definition: vscode.TaskDefinition, cancel = false): Promise<number | undefined> {
	const available = await vscode.tasks.fetchTasks({ type: 'mmlx' });
	const task = available.find(task => task.definition.format === (definition.format === 'both' ? undefined : definition.format));
	assert.ok(task, 'mmlx build task is not registered');
	task.definition = { ...task.definition, ...definition };
	task.name = `mmlx build test ${Date.now()}`;
	return new Promise((resolve, reject) => {
		const subscriptions: vscode.Disposable[] = [];
		const timeout = setTimeout(() => {
			cleanup();
			reject(new Error('Timed out waiting for mmlx build task'));
		}, 30000);
		function cleanup(): void {
			clearTimeout(timeout);
			for (const subscription of subscriptions) { subscription.dispose(); }
		}
		subscriptions.push(vscode.tasks.onDidEndTaskProcess(event => {
			if (event.execution.task.name === task.name) {
				cleanup();
				resolve(event.exitCode);
			}
		}));
		if (cancel) {
			subscriptions.push(vscode.tasks.onDidStartTaskProcess(event => {
				if (event.execution.task.name === task.name) {
					event.execution.terminate();
				}
			}));
		}
		void vscode.tasks.executeTask(task).then(undefined, error => { cleanup(); reject(error); });
	});
}

function waitForDiagnostics(uri: vscode.Uri, count: number): Promise<void> {
	return new Promise((resolve, reject) => {
		const subscription = vscode.languages.onDidChangeDiagnostics(() => check());
		const timeout = setTimeout(() => {
			subscription.dispose();
			const diagnostics = vscode.languages.getDiagnostics(uri)
				.filter(diagnostic => diagnostic.source === 'mmlx');
			reject(new Error(`Timed out waiting for ${count} mmlx diagnostics for ${uri}: ${JSON.stringify(diagnostics)}`));
		}, 15000);
		function check(): void {
			const diagnostics = vscode.languages.getDiagnostics(uri)
				.filter(diagnostic => diagnostic.source === 'mmlx');
			if (diagnostics.length === count) {
				clearTimeout(timeout);
				subscription.dispose();
				resolve();
			}
		}
		check();
	});
}

suite('mmlx extension', () => {
	test('MML playback state requests use UTF-8 byte offsets for the Rust parser', async () => {
		const source = '🎵 A t120';
		let request: { method: string; params: { source: string; offset: number } } | undefined;
		const response = playbackStateScan({ tempo: 't120' }, { hasTempo: true });
		const client = {
			sendRequest: async (method: string, params: { source: string; offset: number }) => {
				request = { method, params };
				return response;
			}
		} as unknown as LanguageClient;
		const result = await requestMmlPlaybackState(client, source, source.length);
		assert.strictEqual(request?.method, 'mmlx/playbackState');
		assert.deepStrictEqual(request?.params, {
			source,
			offset: new TextEncoder().encode(source).length,
			initialState: {}
		});
		assert.deepStrictEqual(result, response);
	});

	test('Stepify MML Selection replaces the selection with the language server result', async () => {
		const source = 'A t120 o4 l8 ccccdeefff';
		const document = await vscode.workspace.openTextDocument({ language: 'mmlx', content: source });
		const editor = await vscode.window.showTextDocument(document);
		editor.selection = new vscode.Selection(0, 0, 0, source.length);
		const client = {
			isRunning: () => true,
			sendRequest: async (method: string, params: { source: string }) => {
				assert.strictEqual(method, 'mmlx/stepifySelection');
				assert.deepStrictEqual(params, { source });
				return 'A c4d16e8f8.';
			}
		} as unknown as LanguageClient;
		const context = { subscriptions: [] as vscode.Disposable[] } as unknown as vscode.ExtensionContext;
		try {
			registerStepifySelectionCommand(context, () => client);
			await vscode.commands.executeCommand('mmlx.stepifySelection');
			assert.strictEqual(document.getText(), 'A c4d16e8f8.');
		} finally {
			for (const subscription of context.subscriptions) { subscription.dispose(); }
		}
	});

	test('track tick hover calculates on demand for the hovered position or selected range', async function () {
		this.timeout(5000);
		const document = await vscode.workspace.openTextDocument({ language: 'mmlx', content: 'A l8 c4 d4\nB c1\n' });
		const editor = await vscode.window.showTextDocument(document);
		const requests: { method: string; params: Record<string, unknown> }[] = [];
		const client = {
			isRunning: () => true,
			code2ProtocolConverter: {
				asTextDocumentPositionParams: (target: vscode.TextDocument, position: vscode.Position) => ({
					textDocument: { uri: target.uri.toString() },
					position: { line: position.line, character: position.character }
				})
			},
			sendRequest: async (method: string, params: Record<string, unknown>) => {
				requests.push({ method, params });
				return method === 'mmlx/trackLengthInRange'
					? { ticks: 48, looping: true }
					: { channel: 'A', ticks: 96, looping: false };
			}
		} as unknown as LanguageClient;
		const context = { subscriptions: [] as vscode.Disposable[] } as unknown as vscode.ExtensionContext;
		const output = vscode.window.createOutputChannel('Track length hover test');
		try {
			registerTrackLengthHover(context, () => client, output);
			assert.strictEqual(requests.length, 0);
			const positionHovers = await vscode.commands.executeCommand<vscode.Hover[]>(
				'vscode.executeHoverProvider', document.uri, new vscode.Position(0, 2)
			);
			assert.ok(positionHovers?.some(hover =>
				hover.contents.some(content => content instanceof vscode.MarkdownString
					&& content.value.includes('A: 96 ticks'))));
			assert.strictEqual(requests.at(-1)?.method, 'mmlx/trackLengthAtPosition');
			assert.deepStrictEqual(requests.at(-1)?.params, {
				textDocument: { uri: document.uri.toString() },
				position: { line: 0, character: 2 }
			});

			editor.selection = new vscode.Selection(0, 2, 0, 5);
			const rangeHovers = await vscode.commands.executeCommand<vscode.Hover[]>(
				'vscode.executeHoverProvider', document.uri, new vscode.Position(0, 3)
			);
			assert.ok(rangeHovers?.some(hover =>
				hover.contents.some(content => content instanceof vscode.MarkdownString
					&& content.value.includes('Selection: 48 ticks (loop)'))));
			const rangeRequest = requests.at(-1);
			assert.strictEqual(rangeRequest?.method, 'mmlx/trackLengthInRange');
			assert.deepStrictEqual(rangeRequest?.params, {
				textDocument: { uri: document.uri.toString() },
				range: { start: { line: 0, character: 2 }, end: { line: 0, character: 5 } }
			});
		} finally {
			for (const subscription of context.subscriptions) { subscription.dispose(); }
			output.dispose();
		}
	});

	test('FM Voice lock remains available after closing its source document', async function () {
		this.timeout(10000);
		const extension = vscode.extensions.all.find(item => item.packageJSON.name === 'mmlx-lsp');
		assert.ok(extension);
		const firstDocument = await vscode.workspace.openTextDocument({ language: 'mmlx', content: '@0 = {}\nA c4\n' });
		const firstEditor = await vscode.window.showTextDocument(firstDocument);
		const context = { extensionUri: extension.extensionUri, subscriptions: [] as vscode.Disposable[] };
		const messages = new vscode.EventEmitter<unknown>();
		const events = new vscode.EventEmitter<void>();
		type VoiceUpdate = { type: string; voice?: unknown; name?: string | null; source?: string;
			locked?: boolean; retained?: boolean };
		const updates: VoiceUpdate[] = [];
		const changed = new vscode.EventEmitter<VoiceUpdate>();
		const voice = {
			number: 0, algorithm: 7, feedback: 0, operatorMask: 15, position: { line: 0, character: 0 },
			parameterRanges: [],
			range: { start: { line: 0, character: 0 }, end: { line: 0, character: 6 } },
			operators: Array.from({ length: 4 }, () => ({
				ar: 31, d1r: 0, d2r: 0, rr: 15, d1l: 0, tl: 32, ks: 0, mul: 1, dt1: 0, dt2: 0, ame: 0
			}))
		};
		const client = {
			isRunning: () => true,
			code2ProtocolConverter: { asTextDocumentPositionParams: (document: vscode.TextDocument) => ({
				textDocument: { uri: document.uri.toString() }, position: { line: 0, character: 0 }
			}) },
			sendRequest: async (_method: string, params: { textDocument: { uri: string } }) => ({
				...voice,
				name: params.textDocument.uri === firstDocument.uri.toString() ? 'Voice A' : 'Voice B'
			})
		} as unknown as LanguageClient;
		const provider = new VoiceViewProvider(context as unknown as vscode.ExtensionContext, () => client,
			async () => [], async () => []);
		const view = { visible: true, onDidChangeVisibility: events.event, onDidDispose: events.event,
			webview: { cspSource: 'https://test.invalid', asWebviewUri: (uri: vscode.Uri) => uri,
				onDidReceiveMessage: messages.event, postMessage: (message: VoiceUpdate) => {
					updates.push(message); changed.fire(message); return Promise.resolve(true);
				} } } as unknown as vscode.WebviewView;
		const waitFor = (predicate: (message: VoiceUpdate) => boolean, after = 0): Promise<VoiceUpdate> => {
			const existing = updates.slice(after).find(predicate);
			if (existing) { return Promise.resolve(existing); }
			return new Promise((resolve, reject) => {
				const subscription = changed.event(message => {
					if (predicate(message)) { clearTimeout(timer); subscription.dispose(); resolve(message); }
				});
				const timer = setTimeout(() => {
					subscription.dispose();
					reject(new Error('Timed out waiting for FM Voice update'));
				}, 3000);
			});
		};
		try {
			await provider.resolveWebviewView(view);
			const initial = await waitFor(message => message.type === 'voice' && message.name === 'Voice A');
			assert.ok(initial.voice);
			const lockStart = updates.length;
			provider.toggleVoiceLock();
			assert.strictEqual((provider as unknown as { voiceLocked: boolean }).voiceLocked, true);
			assert.strictEqual(updates.at(-1)?.locked, true, 'Locking must publish the updated lock state');
			await waitFor(message => message.type === 'voice' && message.locked === true, lockStart);

			const closed = new Promise<void>((resolve, reject) => {
				const subscription = vscode.workspace.onDidCloseTextDocument(document => {
					if (document === firstDocument) { clearTimeout(timer); subscription.dispose(); resolve(); }
				});
				const timer = setTimeout(() => { subscription.dispose(); reject(new Error('Locked source document did not close')); }, 3000);
			});
			await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
			await closed;
			assert.ok(firstEditor.document.isClosed);

			const secondDocument = await vscode.workspace.openTextDocument({ language: 'mmlx', content: '@1 = {}\nA d4\n' });
			await vscode.window.showTextDocument(secondDocument);
			const secondVoice = await waitFor(message => message.type === 'voice' && message.locked === true);
			assert.strictEqual(secondVoice.name, 'Voice A', 'The pinned voice remains visible after switching documents');
			const unlockStart = updates.length;
			provider.toggleVoiceLock();
			const unlockedVoice = await waitFor(message => message.type === 'voice' && message.locked === false, unlockStart);
			assert.strictEqual(unlockedVoice.retained, false);
			assert.strictEqual(vscode.window.activeTextEditor?.document, secondDocument);
		} finally {
			provider.dispose();
			for (const subscription of context.subscriptions) { subscription.dispose(); }
			messages.dispose(); events.dispose(); changed.dispose();
			if (!firstDocument.isClosed) { await vscode.commands.executeCommand('workbench.action.closeActiveEditor'); }
		}
	});

	test('FM Voice MML test plays through the connected WASM, finishes silently and reports MML errors', async function () {
		this.timeout(20000);
		const extension = vscode.extensions.all.find(extension => extension.packageJSON.name === 'mmlx-lsp'); assert.ok(extension);
		const voice = { algorithm: 7, feedback: 0, operatorMask: 15, operators: Array.from({ length: 4 }, () => ({
			ar: 31, d1r: 0, d2r: 0, rr: 15, d1l: 0, tl: 32, ks: 0, mul: 1, dt1: 0, dt2: 0, ame: 1
		})) };
		let state: EmulationState | undefined; let testing = false; let testError = false; let dormant: boolean | undefined;
		let receive!: (pcm: ArrayBuffer) => void;
		const changed = new vscode.EventEmitter<boolean>();
		const session = new EmulationSession(extension.extensionUri, await Wasm.load(), value => { state = value; }, pcm => receive(pcm), undefined,
			(playing, error) => { testing = playing; testError = error; changed.fire(playing); }, undefined,
			value => { dormant = value; });
		const render = () => new Promise<ArrayBuffer>(resolve => { receive = resolve; session.request(); });
		const energy = (pcm: ArrayBuffer) => new Float32Array(pcm).reduce((sum, value) => sum + Math.abs(value), 0);
		try {
			await session.connect(48000, voice); assert.ok(state?.connected);
			session.note({ type: 'noteOn', source: 0, channel: 0, note: 84, velocity: 127 });
			for (let count = 0; count < 10; count++) { await render(); }
			session.startVoiceTest('t240 y24,128 y25,64 o4 c16', voice);
			let total = 0;
			for (let count = 0; count < 100 && testing; count++) { total += energy(await render()); }
			assert.ok(total > 1 && !testing && state?.connected);
			for (let count = 0; count < 10; count++) {
				assert.ok(new Float32Array(await render()).every(value => Math.abs(value) < 0.0001), 'No extra tone after the MML test');
			}
			session.note({ type: 'noteOff', source: 0, channel: 0, note: 84 });
			for (let count = 0; count < 20 && dormant !== true; count++) { await render(); }
			assert.strictEqual(dormant, true, 'YM2151 must report its actual dormant transition after sustained silence');
			session.note({ type: 'noteOn', source: 0, channel: 0, note: 84, velocity: 127 });
			await render();
			assert.strictEqual(dormant, false, 'A key-on must wake YM2151 and report the transition');
			session.startVoiceTest('MH0,200,64,0,5,0,1 t240 o4 c16', voice);
			for (let count = 0; count < 100 && testing; count++) { await render(); }
			assert.ok(!testing && !testError);
			session.note({ type: 'noteOn', source: 0, channel: 0, note: 69, velocity: 127 });
			const samples: number[] = [];
			for (let count = 0; count < 80; count++) {
				const pcm = new Float32Array(await render());
				for (let index = 0; index < pcm.length; index += 2) { samples.push(pcm[index]); }
			}
			const crossings: number[] = [];
			for (let index = 4096; index < samples.length - 1; index++) {
				if (samples[index] <= 0 && samples[index + 1] > 0) { crossings.push(index); }
			}
			const periods = crossings.slice(1).map((value, index) => value - crossings[index]);
			assert.ok(periods.length > 100 && Math.max(...periods) - Math.min(...periods) > 3, 'MML hardware LFO persists in real WASM keyboard audio');
			const reset = session.reset(voice);
			assert.strictEqual(session.reset(voice), reset, 'Repeated reset waits for the same operation');
			assert.ok(await reset);
			assert.ok(state?.connected && !testing && !testError, 'Reset keeps the WASM process connected');
			assert.strictEqual(energy(await render()), 0, 'Reset silences old keyboard audio');
			session.note({ type: 'noteOn', source: 0, channel: 0, note: 69, velocity: 127 });
			assert.ok(energy(await render()) > 1, 'Keyboard notes work after reset');
			session.startVoiceTest('invalid???', voice);
			await new Promise<void>((resolve, reject) => {
				const timer = setTimeout(() => { subscription.dispose(); reject(new Error('Voice test error did not stop')); }, 3000);
				const subscription = changed.event(playing => { if (!playing) { clearTimeout(timer); subscription.dispose(); resolve(); } });
			});
			assert.ok(testError && state?.connected && !state.error);
			session.startVoiceTest('@42 o4 c16', voice);
			for (let count = 0; count < 100 && testing; count++) { await render(); }
			assert.ok(!testing && testError && state?.connected, 'Chip State MML still reports undefined source voices');
			session.startVoiceTest('A @1 t120 cdef grgr af>c<a g1', voice, undefined, true);
			let selectionEnergy = 0;
			for (let count = 0; count < 30 && testing; count++) { selectionEnergy += energy(await render()); }
			assert.ok(testing && !testError && state?.connected && selectionEnergy > 1,
				'Editor selection ignores @n and produces audio');
			session.stopVoiceTest();
			session.startVoiceTest(lfoSelection, voice, undefined, true);
			let lfoSelectionEnergy = 0;
			for (let count = 0; count < 300 && testing; count++) { lfoSelectionEnergy += energy(await render()); }
			assert.ok(lfoSelectionEnergy > 1 && !testError, 'The reported pitch-LFO selection plays initially');
			session.stopVoiceTest();
			session.startVoiceTest(lfoSelection, voice, lfoSelectionState.tempo, true, undefined,
				lfoSelectionState.octave, lfoSelectionState.volume, lfoSelectionState.gate, undefined);
			lfoSelectionEnergy = 0;
			for (let count = 0; count < 300 && testing; count++) { lfoSelectionEnergy += energy(await render()); }
			assert.ok(lfoSelectionEnergy > 1 && !testError,
				`The reported pitch-LFO selection remains playable when its inherited state is applied again (testing=${testing}, error=${testError}, energy=${lfoSelectionEnergy})`);
			session.stopVoiceTest();
			const firstSelection = 'B v15t80o3l16q8 ab>cd eede8ede4 e8e8d4.dd2';
			const secondSelection = 'B cc<b>c& c8<b>c4c8c8 f4&f8q4g8re8rq8e4';
			session.startVoiceTest(firstSelection, voice, undefined, true);
			let firstSelectionEnergy = 0;
			for (let count = 0; count < 30 && testing; count++) { firstSelectionEnergy += energy(await render()); }
			assert.ok(firstSelectionEnergy > 1 && !testError, 'The first state-setting selection produces audio');
			session.stopVoiceTest();
			session.startVoiceTest(secondSelection, voice, 't80', true, 'l16', 4, ['v15'], 'q8');
			let inheritedStateEnergy = 0;
			for (let count = 0; count < 300 && testing; count++) { inheritedStateEnergy += energy(await render()); }
			assert.ok(inheritedStateEnergy > 1 && !testError,
				'The next selection remains audible with inherited volume and gate when it overrides the gate later');
			session.stopVoiceTest();
			session.startVoiceTest('o4 c1', voice); await render(); session.stopVoiceTest();
			assert.ok(!testing && !testError && state?.connected);
			session.note({ type: 'noteOn', source: 0, channel: 0, note: 60, velocity: 127 });
			for (let count = 0; count < 5; count++) { await render(); }
			assert.ok(energy(await render()) > 1);
		} finally { session.dispose(); changed.dispose(); }
	});
	test('Webview AudioWorklet clears old PCM while preserving in-flight requests', async () => {
		const extension = vscode.extensions.all.find(extension => extension.packageJSON.name === 'mmlx-lsp'); assert.ok(extension);
		const source = new TextDecoder().decode(await vscode.workspace.fs.readFile(vscode.Uri.joinPath(extension.extensionUri, 'assets', 'webview', 'emulationWorklet.js')));
		const { runInNewContext } = await import('node:vm');
		const requests: { type: string; blocks?: number; position?: number }[] = [];
		let Processor!: new () => { frames: number; pending: number; port: { onmessage: (event: { data: unknown }) => void }; process: (inputs: unknown[], outputs: Float32Array[][]) => boolean };
		runInNewContext(source, {
			ArrayBuffer, Float32Array, sampleRate: 48000,
			AudioWorkletProcessor: class { port = { postMessage: (message: { type: string; blocks?: number }) => requests.push(message) }; },
			registerProcessor: (_name: string, constructor: typeof Processor) => { Processor = constructor; }
		});
		const processor = new Processor();
		const send = (data: object) => processor.port.onmessage({ data });
		send({ type: 'start' });
		send({ type: 'pcm', pcm: new Float32Array(1024).fill(0.5).buffer });
		send({ type: 'pcm', pcm: new Float32Array(1024).fill(0.5).buffer });
		assert.strictEqual(processor.frames, 1024); assert.strictEqual(processor.pending, 2);
		send({ type: 'clear' });
		assert.strictEqual(processor.frames, 0); assert.strictEqual(processor.pending, 4);
		assert.strictEqual(requests.at(-1)?.blocks, 2);
		const output = [new Float32Array(128), new Float32Array(128)];
		processor.process([], [output]);
		assert.ok(output.every(channel => channel.every(value => value === 0)));
		send({ type: 'pcm', pcm: new Float32Array(1024).fill(0.25).buffer });
		assert.strictEqual(processor.frames, 512); assert.strictEqual(processor.pending, 3);
		send({ type: 'pcm', pcm: new Float32Array(1024).fill(0.25).buffer });
		for (let index = 0; index < 9; index++) { processor.process([], [output]); }
		const positions = () => requests.filter(message => message.type === 'position').map(message => message.position!);
		assert.strictEqual(positions()[0], 128 / 48000);
		assert.strictEqual(positions().at(-1), 1024 / 48000);
		const before = positions().length;
		processor.process([], [output]); assert.strictEqual(positions().length, before, 'Starvation cannot advance the key clock');
		send({ type: 'clear' }); processor.process([], [output]);
		assert.strictEqual(positions().length, before, 'Clear resets the consumed clock without advancing it');
	});
	test('Webview AudioWorklet plays PCM from the real WASI YM2151 backend while hidden', async function () {
		this.timeout(15000);
		const extension = vscode.extensions.all.find(extension => extension.packageJSON.name === 'mmlx-lsp');
		assert.ok(extension);
		const media = vscode.Uri.joinPath(extension.extensionUri, 'assets', 'webview');
		const panel = vscode.window.createWebviewPanel('mmlx.audioOutputTest', 'mmlx Audio Output Test', vscode.ViewColumn.Beside,
			{ enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [media] });
		const hiddenDocument = await vscode.workspace.openTextDocument({ language: 'plaintext', content: '' });
		type AudioResult = { pcmBlocks: number; requestedBlocks: number; maxRms: number; hiddenBlocks: number; hiddenRms: number; analysisPeak: number; spectrumPeak: number; state: string };
		let resolveResult!: (message: AudioResult) => void;
		let rejectResult!: (error: Error) => void;
		const response = new Promise<AudioResult>((resolve, reject) => {
			resolveResult = resolve; rejectResult = reject;
		});
		const tone = { algorithm: 2, feedback: 7, operatorMask: 15, operators: [
			{ ar: 28, d1r: 4, d2r: 0, rr: 5, d1l: 1, tl: 37, ks: 2, mul: 1, dt1: 7, dt2: 0, ame: 0 },
			{ ar: 22, d1r: 9, d2r: 1, rr: 2, d1l: 1, tl: 47, ks: 2, mul: 12, dt1: 0, dt2: 0, ame: 0 },
			{ ar: 29, d1r: 4, d2r: 3, rr: 6, d1l: 1, tl: 37, ks: 1, mul: 3, dt1: 3, dt2: 0, ame: 0 },
			{ ar: 15, d1r: 7, d2r: 0, rr: 5, d1l: 10, tl: 0, ks: 2, mul: 1, dt1: 0, dt2: 0, ame: 1 }
		] };
		const session = new EmulationSession(extension.extensionUri, await Wasm.load(), state => {
			if (state.error) { rejectResult(new Error(state.error)); }
			void panel.webview.postMessage({ type: 'state', ...state });
		}, pcm => { void panel.webview.postMessage({ type: 'pcm', pcm }); });
		const stages: unknown[] = [];
		async function startWithUserGesture(): Promise<void> {
			const targets = await (await fetch('http://127.0.0.1:9237/json')).json() as { webSocketDebuggerUrl?: string }[];
			for (const target of targets) {
				if (!target.webSocketDebuggerUrl) { continue; }
				const socket = new WebSocket(target.webSocketDebuggerUrl);
				const contexts: number[] = [];
				const pending = new Map<number, { resolve: (result: Record<string, unknown>) => void; reject: (error: Error) => void }>();
				let sequence = 0;
				socket.addEventListener('message', event => {
					const message = JSON.parse(String(event.data));
					if (message.method === 'Runtime.executionContextCreated') { contexts.push(message.params.context.id); }
					const request = pending.get(message.id);
					if (request) { pending.delete(message.id); if (message.error) { request.reject(new Error(message.error.message)); } else { request.resolve(message.result); } }
				});
				function command(method: string, params = {}): Promise<Record<string, unknown>> {
					return new Promise((resolve, reject) => { const id = ++sequence; pending.set(id, { resolve, reject }); socket.send(JSON.stringify({ id, method, params })); });
				}
				try {
					await new Promise<void>((resolve, reject) => { socket.addEventListener('open', () => resolve(), { once: true }); socket.addEventListener('error', () => reject(new Error('Test renderer debug connection failed')), { once: true }); });
					await command('Runtime.enable');
					for (const contextId of contexts) {
						const probe = await command('Runtime.evaluate', { expression: 'typeof window.__mmlxConnectAudio', contextId, returnByValue: true });
						if ((probe.result as { value?: unknown })?.value === 'function') {
							const blocked = await command('Runtime.evaluate', {
								expression: 'Promise.race([window.__mmlxProbeBlockedAudio(), new Promise(resolve => setTimeout(() => resolve({ timeout: true }), 700))])',
								contextId, userGesture: false, awaitPromise: true, returnByValue: true
							});
							assert.deepStrictEqual((blocked.result as { value?: unknown })?.value,
								{ blocked: true, error: 'Error: Audio output requires a click in the mmlx panel.' });
							for (const userGesture of [true, false]) {
								const enabled = await command('Runtime.evaluate', {
									expression: 'window.__mmlxProbeBlockedAudio()', contextId, userGesture, awaitPromise: true, returnByValue: true
								});
								assert.deepStrictEqual((enabled.result as { value?: unknown })?.value, { blocked: false });
							}
							await command('Runtime.evaluate', { expression: 'window.__mmlxConnectAudio()', contextId, userGesture: true });
							return;
						}
					}
				} finally { socket.close(); }
			}
			throw new Error('Audio test Webview renderer was not found');
		}
		const listener = panel.webview.onDidReceiveMessage(message => {
			if (message.type === 'stage') {
				stages.push(message);
				if (message.stage === 'moduleLoaded') { void startWithUserGesture().catch(rejectResult); }
				if (message.stage === 'streaming') {
					void vscode.window.showTextDocument(hiddenDocument, { viewColumn: panel.viewColumn }).then(() => {
						assert.strictEqual(panel.visible, false);
						return panel.webview.postMessage({ type: 'hidden' });
					}).then(undefined, error => rejectResult(error));
				}
			}
			if (message.type === 'ready') {
				void session.connect(message.sampleRate, tone).then(() => {
					session.note({ type: 'noteOn', source: 0, channel: 0, note: 69, velocity: 127 });
				});
			} else if (message.type === 'render') { session.request(message.blocks); }
			else if (message.type === 'result') { resolveResult(message); }
			else if (message.type === 'failure') { rejectResult(new Error(message.error)); }
		});
		const nonce = randomUUID();
		const audioUri = panel.webview.asWebviewUri(vscode.Uri.joinPath(media, 'emulationAudio.js')).toString();
		panel.webview.html = `<!DOCTYPE html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}' ${panel.webview.cspSource}; worker-src ${panel.webview.cspSource} blob:; connect-src ${panel.webview.cspSource};"></head><body>
			<script type="module" nonce="${nonce}">
			import { createEmulationAudio } from '${audioUri}';
			const api = acquireVsCodeApi();
			const NativeContext = AudioContext;
			window.AudioContext = class extends NativeContext {
				constructor(options) { super(options); api.postMessage({ type: 'stage', stage: 'contextCreated', state: this.state }); }
				async resume() {
					api.postMessage({ type: 'stage', stage: 'resumeStarted', state: this.state });
					await super.resume(); api.postMessage({ type: 'stage', stage: 'resumeFinished', state: this.state });
				}
			};
			let analyser; let context; let pcmBlocks = 0; let requestedBlocks = 0; let maxRms = 0; let hiddenStart = null; let hiddenRms = 0;
			let analysisPeak = 0; let spectrumPeak = -Infinity;
			const NativeNode = AudioWorkletNode;
			window.AudioWorkletNode = class extends NativeNode {
				constructor(audio, ...options) {
					super(audio, ...options); context = audio; analyser = audio.createAnalyser(); analyser.fftSize = 2048;
					const mute = audio.createGain(); mute.gain.value = 0;
					this.connect(analyser); analyser.connect(mute).connect(audio.destination);
				}
			};
			const audio = createEmulationAudio(blocks => { requestedBlocks += blocks; api.postMessage({ type: 'render', blocks }); },
				error => api.postMessage({ type: 'failure', error }));
			window.__mmlxProbeBlockedAudio = async () => {
				try { await audio.connect(); audio.disconnect(); return { blocked: false }; }
				catch (error) { return { blocked: true, error: String(error) }; }
			};
			window.addEventListener('message', event => {
				if (event.data.type === 'pcm') {
					pcmBlocks++; audio.pcm(event.data.pcm);
					if (pcmBlocks === 8) { api.postMessage({ type: 'stage', stage: 'streaming' }); }
				}
				else if (event.data.type === 'state' && event.data.connected) { audio.start(); }
				else if (event.data.type === 'hidden') { hiddenStart = pcmBlocks; }
			});
			window.__mmlxConnectAudio = async () => { try {
				const sampleRate = await audio.connect();
				api.postMessage({ type: 'ready', sampleRate });
				const samples = new Float32Array(2048);
				const meter = setInterval(() => {
					analyser.getFloatTimeDomainData(samples);
					const analysis = audio.readAnalysis();
					if (analysis) {
						for (const value of analysis.samples) { analysisPeak = Math.max(analysisPeak, Math.abs(value)); }
						for (const value of analysis.decibels) { spectrumPeak = Math.max(spectrumPeak, value); }
					}
					const rms = Math.sqrt(samples.reduce((sum, value) => sum + value * value, 0) / samples.length);
					maxRms = Math.max(maxRms, rms);
					if (hiddenStart !== null) { hiddenRms = Math.max(hiddenRms, rms); }
				}, 20);
				setTimeout(() => {
					clearInterval(meter);
					api.postMessage({ type: 'result', pcmBlocks, requestedBlocks, maxRms, hiddenBlocks: hiddenStart === null ? 0 : pcmBlocks - hiddenStart, hiddenRms, analysisPeak, spectrumPeak, state: context.state });
					audio.disconnect();
				}, 1000);
			} catch (error) { api.postMessage({ type: 'failure', error: String(error) }); audio.disconnect(); } };
			api.postMessage({ type: 'stage', stage: 'moduleLoaded', secure: isSecureContext, activation: navigator.userActivation.isActive });
			</script></body></html>`;
		const timer = setTimeout(() => rejectResult(new Error(`Webview audio output timed out: ${JSON.stringify(stages)}`)), 8000);
		try {
			const result = await response;
			console.log('Webview audio output:', JSON.stringify(result));
			assert.strictEqual(result.state, 'running');
			assert.ok(result.requestedBlocks > 4, JSON.stringify(result));
			assert.ok(result.pcmBlocks > 4, JSON.stringify(result));
			assert.ok(result.maxRms > 0.0001, JSON.stringify(result));
			assert.ok(result.hiddenBlocks > 4, JSON.stringify(result));
			assert.ok(result.hiddenRms > 0.0001, JSON.stringify(result));
			assert.ok(result.analysisPeak > 0.0001, JSON.stringify(result));
			assert.ok(result.spectrumPeak > -80 && result.spectrumPeak <= 0, JSON.stringify(result));
		} finally { clearTimeout(timer); listener.dispose(); session.dispose(); panel.dispose(); }
	});
	test('Browser Emulation Worker supplies real FM and PCM while Extension Host is blocked', async function () {
		this.timeout(20000);
		const extension = vscode.extensions.all.find(extension => extension.packageJSON.name === 'mmlx-lsp'); assert.ok(extension);
		const media = vscode.Uri.joinPath(extension.extensionUri, 'assets', 'webview');
		const wasmRoot = vscode.Uri.joinPath(extension.extensionUri, 'server', 'target', 'wasm32-wasip1', 'release');
		const panel = vscode.window.createWebviewPanel('mmlx.browserAudioTest', 'Browser Audio Test', vscode.ViewColumn.Beside,
			{ enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [media, wasmRoot] });
		const pdx = new Uint8Array(768 + 17000); const table = new DataView(pdx.buffer);
		table.setUint32(9 * 8, 768); table.setUint32(9 * 8 + 4, 17000); pdx.fill(0x7f, 768);
		let resolve!: (message: { delta: number; rms: number; mutedRms: number; resumed: number; ended: boolean; hostRequests: number; assets: number }) => void;
		let reject!: (error: Error) => void;
		const result = new Promise<Parameters<typeof resolve>[0]>((done, failed) => { resolve = done; reject = failed; });
		const stages: unknown[] = [];
		async function start(): Promise<void> {
			const targets = await (await fetch('http://127.0.0.1:9237/json')).json() as { webSocketDebuggerUrl?: string }[];
			for (const target of targets) {
				if (!target.webSocketDebuggerUrl) { continue; }
				const socket = new WebSocket(target.webSocketDebuggerUrl); const contexts: number[] = []; let id = 0;
				const pending = new Map<number, (value: { result?: { value?: unknown } }) => void>();
				socket.addEventListener('message', event => {
					const message = JSON.parse(String(event.data));
					if (message.method === 'Runtime.executionContextCreated') { contexts.push(message.params.context.id); }
					const callback = pending.get(message.id); if (callback) { pending.delete(message.id); callback(message.result); }
				});
				const command = (method: string, params = {}) => new Promise<{ result?: { value?: unknown } }>(done => {
					const sequence = ++id; pending.set(sequence, done); socket.send(JSON.stringify({ id: sequence, method, params }));
				});
				try {
					await new Promise<void>((done, failed) => { socket.addEventListener('open', () => done(), { once: true }); socket.addEventListener('error', () => failed(new Error('Renderer connection failed')), { once: true }); });
					await command('Runtime.enable');
					for (const contextId of contexts) {
						const probe = await command('Runtime.evaluate', { expression: 'typeof window.__mmlxBrowserAudio', contextId, returnByValue: true });
						if (probe.result?.value === 'function') {
							await command('Runtime.evaluate', { expression: 'window.__mmlxBrowserAudio()', contextId, userGesture: true }); return;
						}
					}
				} finally { socket.close(); }
			}
			throw new Error('Browser audio test renderer not found');
		}
		const listener = panel.webview.onDidReceiveMessage(message => {
			stages.push(message.type === 'asset' ? { type: 'asset' } : message);
			if (message.type === 'loaded') { void start().catch(reject); }
			else if (message.type === 'asset') { void panel.webview.postMessage({ type: 'asset', bytes: new Uint8Array(Buffer.from(pdx)) }); }
			else if (message.type === 'block') {
				const until = performance.now() + 600; while (performance.now() < until) { Math.sqrt(performance.now()); }
			} else if (message.type === 'result') { resolve(message); }
			else if (message.type === 'failure') { reject(new Error(message.error)); }
		});
		const nonce = randomUUID();
		const audioUri = panel.webview.asWebviewUri(vscode.Uri.joinPath(media, 'emulationAudio.js')).toString();
		const wasm = panel.webview.asWebviewUri(vscode.Uri.joinPath(wasmRoot, 'mmlx-emulator.wasm')).toString();
		const source = '#pcmfile "drums"\n' + playbackSource.replace('A t120 @1 o4 l8 cdef', 'A t120 @1 o4 L c1\nP F2 o1 L c1');
		panel.webview.html = `<!DOCTYPE html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}' 'wasm-unsafe-eval' ${panel.webview.cspSource}; worker-src blob:; connect-src ${panel.webview.cspSource};"></head><body>
		<div role="tabpanel"><div id="playback-monitors"><span data-spectrum-state></span><canvas data-spectrum></canvas></div></div>
		<script type="module" nonce="${nonce}">
		import {createEmulationAudio} from '${audioUri}';
		import {createAudioMonitors} from '${panel.webview.asWebviewUri(vscode.Uri.joinPath(media, 'audioMonitors.js'))}';
		const api=acquireVsCodeApi(); let position=0; let hostRequests=0; let assets=0; let ended=false; let ready;
		const delay=milliseconds=>new Promise(resolve=>setTimeout(resolve,milliseconds));
		const audio=createEmulationAudio(()=>hostRequests++,error=>api.postMessage({type:'failure',error}),()=>{ended=true;},value=>{position=value;});
		const monitorRoot=document.getElementById('playback-monitors');
		const monitor=createAudioMonitors(monitorRoot,()=>audio.readAnalysis());
		const rms=()=>{const analysis=audio.readAnalysis();if(!analysis)return 0;const samples=analysis.samples.subarray(-1024);return Math.sqrt(samples.reduce((sum,value)=>sum+value*value,0)/samples.length);};
		const onEvent=event=>{
			api.postMessage({type:'stage',event:event.type});
			if(event.type==='ready'){audio.start();monitor.setConnected(true);ready();}
			else if(event.type==='asset'){assets++;api.postMessage({type:'asset'});}
			else if(event.type==='error'){api.postMessage({type:'failure',error:event.error});}
		};
		window.addEventListener('message',event=>{if(event.data.type==='asset')audio.workerAsset(event.data.bytes);});
		window.__mmlxBrowserAudio=async()=>{try{
			const sampleRate=await audio.connect();audio.setVolume(0);api.postMessage({type:'stage',event:'audioConnected'});
			const started=new Promise(resolve=>{ready=resolve;});
			await audio.connectWorker({type:'browserPlaybackInit',id:1,wasm:${JSON.stringify(wasm)},sampleRate,options:{source:${JSON.stringify(source)},looped:true,muted:0,adpcmMode:'through',pdxConfigured:false}},onEvent);
			await started;audio.readAnalysis();await delay(100);
			const before=position;api.postMessage({type:'block'});await delay(700);
			const delta=position-before;const energy=rms();
			if(monitorRoot.dataset.state!=='active')throw new Error('Playback spectrum must follow actual Worker PCM');
			const canvas=monitorRoot.querySelector('canvas');const pixels=canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data;
			let spectrumPixels=0;for(let index=0;index<pixels.length;index+=4){if(pixels[index]>180&&pixels[index+1]>100&&pixels[index+2]<150)spectrumPixels++;}
			if(spectrumPixels<20)throw new Error('Actual Playback audio must draw spectrum peaks');
			audio.setMuted(511);await delay(150);const mutedRms=rms();
			await audio.pause();await delay(50);const paused=position;await delay(100);
			if(position!==paused)throw new Error('Pause must hold consumed position');
			audio.setMuted(0);await audio.resume();await delay(150);const resumed=position-paused;
			if(rms()<.0001)throw new Error('Unmute and resume must restore PCM');
			audio.disconnect();position=0;
			const rate=await audio.connect();audio.setVolume(0);const finite=new Promise(resolve=>{ready=resolve;});
			await audio.connectWorker({wasm:${JSON.stringify(wasm)},sampleRate:rate,options:{source:'A r64',looped:false,muted:0,pdxConfigured:false}},onEvent);
			await finite;await delay(200);
			api.postMessage({type:'result',delta,rms:energy,mutedRms,resumed,ended,hostRequests,assets});monitor.dispose();audio.disconnect();
		}catch(error){api.postMessage({type:'failure',error:String(error)});monitor.dispose();audio.disconnect();}};
		api.postMessage({type:'loaded'});
		</script></body></html>`;
		const timer = setTimeout(() => reject(new Error('Browser Worker audio test timed out: ' + JSON.stringify(stages))), 15000);
		try {
			const values = await result; console.log('Browser Worker audio:', JSON.stringify(values));
			assert.ok(values.delta >= .6, JSON.stringify(values)); assert.ok(values.rms > .0001, JSON.stringify(values));
			assert.strictEqual(values.mutedRms, 0); assert.ok(values.resumed > .1); assert.ok(values.ended);
			assert.strictEqual(values.hostRequests, 0); assert.strictEqual(values.assets, 1);
		} finally { clearTimeout(timer); listener.dispose(); panel.dispose(); }
	});

	test('FM Voice audio analysis preserves output and releases buffers on reconnect', async () => {
		const extension = vscode.extensions.all.find(extension => extension.packageJSON.name === 'mmlx-lsp');
		assert.ok(extension);
		const { createEmulationAudio } = await import(vscode.Uri.joinPath(extension.extensionUri, 'assets', 'webview', 'emulationAudio.js').toString());
		const globals = globalThis as unknown as Record<string, unknown>;
		const original = { AudioContext: globals.AudioContext, AudioWorkletNode: globals.AudioWorkletNode };
		class MockNode {
			outputs: unknown[] = []; disconnected = false;
			connect(target: unknown): void { this.outputs.push(target); }
			disconnect(): void { this.disconnected = true; }
		}
		class MockAnalyser extends MockNode {
			fftSize = 0;
			get frequencyBinCount(): number { return this.fftSize / 2; }
			getFloatTimeDomainData(data: Float32Array): void { data.fill(.25); }
			getFloatFrequencyData(data: Float32Array): void { data.fill(-20); }
		}
		class MockContext {
			state = 'running'; sampleRate = 48000; destination = {};
			audioWorklet = { addModule: async () => {} };
			analysers: MockAnalyser[] = [];
			gain = Object.assign(new MockNode(), { gain: { value: 1 } });
			constructor() { contexts.push(this); }
			async resume(): Promise<void> { this.state = 'running'; }
			async close(): Promise<void> { this.state = 'closed'; }
			createGain(): typeof this.gain { return this.gain; }
			createAnalyser(): MockAnalyser { const node = new MockAnalyser(); this.analysers.push(node); return node; }
		}
		const contexts: MockContext[] = [];
		const worklets: MockNode[] = [];
		globals.AudioContext = MockContext;
		globals.AudioWorkletNode = class extends MockNode {
			port = { postMessage: () => {} };
			constructor() { super(); worklets.push(this); }
		};
		const audio = createEmulationAudio(() => {}, () => {});
		try {
			assert.strictEqual(audio.readAnalysis(), null);
			await audio.connect();
			assert.strictEqual(contexts[0].analysers.length, 0);
			const data = audio.readAnalysis();
			assert.strictEqual(data.sampleRate, 48000);
			assert.strictEqual(data.samples.length, 32768); assert.strictEqual(data.decibels.length, 4096);
			assert.strictEqual(data.samples[0], .25); assert.strictEqual(data.decibels[0], -20);
			assert.strictEqual(audio.readAnalysis(), data);
			assert.strictEqual(worklets[0].outputs[0], contexts[0].gain);
			assert.strictEqual(contexts[0].gain.outputs[0], contexts[0].destination);
			assert.strictEqual(worklets[0].outputs.length, 3);
			contexts[0].state = 'suspended'; assert.strictEqual(audio.readAnalysis(), null);
			contexts[0].state = 'running';
			audio.disconnect(); assert.strictEqual(audio.readAnalysis(), null);
			assert.ok(contexts[0].analysers.every(node => node.disconnected));
			await audio.connect(); assert.notStrictEqual(audio.readAnalysis(), data);
		} finally {
			audio.disconnect();
			for (const [name, value] of Object.entries(original)) { if (value === undefined) { delete globals[name]; } else { globals[name] = value; } }
		}
	});

	test('FM Voice oscilloscope aligns reference periods across sample rates and pitches', async () => {
		const extension = vscode.extensions.all.find(extension => extension.packageJSON.name === 'mmlx-lsp');
		assert.ok(extension);
		const { noteFrequency, findScopeStart } = await import(vscode.Uri.joinPath(extension.extensionUri, 'assets', 'webview', 'audioMonitors.js').toString());
		assert.strictEqual(noteFrequency(69), 440);
		for (const sampleRate of [44100, 48000, 96000]) {
			for (const note of [0, 36, 69, 108, 127]) {
				const period = sampleRate / noteFrequency(note); const span = period * 2;
				const wave = (phase: number) => Float32Array.from({ length: 32768 }, (_, index) => .4 * Math.sin(2 * Math.PI * index / period + phase));
				const first = wave(0); const shifted = wave(1.7);
				const sample = (samples: Float32Array, position: number) => {
					const index = Math.floor(position); return samples[index] + (samples[index + 1] - samples[index]) * (position - index);
				};
				const start = findScopeStart(first, period, span);
				const reference = Float32Array.from({ length: 128 }, (_, index) => sample(first, start + span * index / 127));
				const aligned = findScopeStart(shifted, period, span, reference);
				const error = Math.sqrt(reference.reduce((sum, value, index) => sum + (value - sample(shifted, aligned + span * index / 127)) ** 2, 0) / reference.length);
				assert.ok(aligned >= 0 && aligned + span < first.length - 1);
				assert.ok(error < .12, `MIDI ${note} at ${sampleRate} Hz: ${error}`);
			}
		}
	});

	test('FM Voice and Playback audio monitors draw signal and adapt to panel widths', async function () {
		this.timeout(15000);
		const extension = vscode.extensions.all.find(extension => extension.packageJSON.name === 'mmlx-lsp');
		assert.ok(extension);
		const media = vscode.Uri.joinPath(extension.extensionUri, 'assets', 'webview');
		const panel = vscode.window.createWebviewPanel('mmlx.monitorTest', 'mmlx Audio Monitor Test', vscode.ViewColumn.Beside,
			{ enableScripts: true, localResourceRoots: [media] });
		let resolveResult!: () => void; let rejectResult!: (error: Error) => void;
		const result = new Promise<void>((resolve, reject) => { resolveResult = resolve; rejectResult = reject; });
		const listener = panel.webview.onDidReceiveMessage(message => {
			if (message.type === 'monitorResult') { resolveResult(); }
			else if (message.type === 'monitorFailure') { rejectResult(new Error(message.error)); }
		});
		const nonce = randomUUID();
		const template = new TextDecoder().decode(await vscode.workspace.fs.readFile(vscode.Uri.joinPath(media, 'voice.html')));
		const probe = `<script type="module" nonce="${nonce}">
		import { createAudioMonitors } from '${panel.webview.asWebviewUri(vscode.Uri.joinPath(media, 'audioMonitors.js'))}';
		const api = acquireVsCodeApi();
		const check = (condition, message) => { if (!condition) { throw new Error(message); } };
		const wait = () => new Promise(resolve => setTimeout(resolve, 90));
		const root = document.getElementById('audio-monitors');
		const section = document.getElementById('voice-controls'); section.hidden = false;
		document.getElementById('start-controls').hidden = true;
		const data = { sampleRate: 48000, samples: Float32Array.from({ length: 32768 }, (_, index) => .4 * Math.sin(2 * Math.PI * 440 * index / 48000)), decibels: new Float32Array(4096).fill(-100) };
		data.decibels[Math.round(440 * 8192 / 48000)] = -12;
		let reads = 0;
		const monitors = createAudioMonitors(root, () => { reads++; return data; });
		try {
			check(root.dataset.state === 'disconnected', 'Monitors must start disconnected');
			monitors.setNote({ event: 'noteOn', note: 69, velocity: 100 }); monitors.setConnected(true);
			check(root.dataset.state === 'active' && document.getElementById('scope-reference').textContent.includes('440.0 Hz'), 'Signal and note reference must appear');
			check(monitors.gain === 4, 'Oscilloscope must default to fixed x4 gain');
			const gainInput = document.getElementById('scope-gain');
			gainInput.value = '16'; gainInput.dispatchEvent(new Event('change'));
			check(monitors.gain === 16, 'Gain control must adjust the fixed amplitude scale');
			monitors.setGain(1); check(gainInput.value === '1', 'Saved gain must restore the control');
			monitors.setGain(99); check(monitors.gain === 4, 'Invalid saved gain must fall back to x4');
			for (const width of [800, 320]) {
				root.style.width = width + 'px'; await wait();
				const scope = root.querySelector('#oscilloscope'); const spectrum = root.querySelector('#spectrum');
				const context = spectrum.getContext('2d'); const originalText = context.fillText;
				const labels = [];
				context.fillText = function(text, horizontal, vertical) {
					if (vertical > spectrum.clientHeight - 20) {
						const size = this.measureText(text).width;
						const left = horizontal - (this.textAlign === 'center' ? size / 2 : this.textAlign === 'right' ? size : 0);
						labels.push({ text, left, right: left + size });
					}
					originalText.call(this, text, horizontal, vertical);
				};
				monitors.setConnected(true); context.fillText = originalText;
				check(labels.at(-1).text === '20k', 'Spectrum must retain the maximum frequency label');
				for (let index = 1; index < labels.length; index++) { check(labels[index].left - labels[index - 1].right >= 5, 'Frequency labels must not overlap'); }
				const first = scope.getBoundingClientRect(); const second = spectrum.getBoundingClientRect();
				check(width === 800 ? Math.abs(first.top - second.top) < 1 : second.top > first.bottom, 'Monitors must adapt to panel width');
				check(scope.height === Math.round(scope.clientHeight * Math.min(devicePixelRatio || 1, 3)), 'Canvas must use device pixel ratio');
				const pixels = scope.getContext('2d').getImageData(0, 0, scope.width, scope.height).data;
				let waveform = 0;
				for (let index = 0; index < pixels.length; index += 4) { if (pixels[index] < 130 && pixels[index + 1] > 150 && pixels[index + 2] > 100) { waveform++; } }
				check(waveform > 100, 'Oscilloscope must draw a visible waveform');
				const bins = spectrum.getContext('2d').getImageData(0, 0, spectrum.width, spectrum.height).data;
				let spectrumPixels = 0;
				for (let index = 0; index < bins.length; index += 4) { if (bins[index] > 180 && bins[index + 1] > 100 && bins[index + 2] < 150) { spectrumPixels++; } }
				check(spectrumPixels > 20, 'Spectrum must draw a visible peak');
			}
			const label = () => document.getElementById('scope-reference').textContent;
			monitors.setNote({ event: 'noteOn', note: 60, velocity: 100 }); monitors.setConnected(true);
			check(label().includes('261.6 Hz'), 'Most recent local note must become the reference');
			monitors.setNote({ type: 'noteOn', channel: 2, note: 72, velocity: 100 }, 'midi'); monitors.setMidiNotes([72]); monitors.setConnected(true);
			check(label().includes('523.3 Hz'), 'MIDI note events must select the reference without duplicate holds');
			monitors.setNote({ type: 'allOff', channel: 2 }, 'midi'); monitors.setMidiNotes([]); monitors.setConnected(true);
			check(label().includes('261.6 Hz'), 'Channel all-off must restore the held local reference');
			monitors.setNote({ event: 'noteOff', note: 60 }); monitors.setConnected(true);
			check(label().includes('440.0 Hz'), 'Release must restore the previous held reference');
			monitors.setNote({ event: 'noteOff', note: 69 }); monitors.setConnected(true);
			check(label().includes('440.0 Hz') && root.dataset.state === 'active', 'Release tail must retain the reference and waveform');
			const beforeHidden = reads; section.hidden = true; await wait();
			check(reads === beforeHidden, 'Hidden tab must stop analysing');
			section.hidden = false; await wait(); check(reads > beforeHidden, 'Visible tab must restart analysing');
			data.samples.fill(0); data.decibels.fill(-Infinity); monitors.setConnected(true);
			check(root.dataset.state === 'silent' && document.getElementById('spectrum-state').textContent === 'Silent', 'Silence must clear the signal state');
			monitors.setConnected(false); const beforeDisconnected = reads; await wait();
			check(reads === beforeDisconnected && root.dataset.state === 'disconnected', 'Disconnect must stop analysing');
			monitors.setConnected(true); monitors.dispose(); const beforeDisposed = reads; await wait();
			check(reads === beforeDisposed, 'Dispose must stop the animation');
			const sleepingReads = reads;
			const sleeping = createAudioMonitors(root, () => { reads++; return data; });
			try {
				sleeping.setConnected(true); sleeping.setDormant(true);
				check(root.dataset.state === 'dormant' && document.getElementById('spectrum-state').textContent === 'Sleeping', 'Dormant YM2151 must show a sleeping state');
				const beforeSleepWait = reads; await wait();
				check(reads === beforeSleepWait, 'Dormant YM2151 must stop analysis reads and animation frames');
				sleeping.setDormant(false);
				check(reads > beforeSleepWait, 'Waking YM2151 must immediately resume analysis');
				await wait(); check(reads > beforeSleepWait + 1, 'Waking YM2151 must resume the animation loop');
			} finally { sleeping.dispose(); }
			check(reads > sleepingReads, 'Monitor lifecycle test must execute reads');
			section.hidden = true;
			const playbackSection = document.getElementById('playback-controls'); playbackSection.hidden = false;
			const playbackRoot = document.getElementById('playback-monitors');
			data.samples.fill(.4); data.decibels[Math.round(440 * 8192 / 48000)] = -12;
			let playbackReads = 0;
			const playback = createAudioMonitors(playbackRoot, () => { playbackReads++; return data; });
			try {
				const spectrum = document.getElementById('playback-spectrum');
				const context = spectrum.getContext('2d');
				context.setLineDash = () => { throw new Error('Playback must not display a reference frequency'); };
				playback.setConnected(true);
				for (const width of [1200, 800, 560, 500, 320]) {
					playbackSection.style.width = width + 'px'; await wait();
					const transport = document.querySelector('.playback-transport').getBoundingClientRect();
					const chart = playbackRoot.getBoundingClientRect();
					const dashboard = document.querySelector('.playback-dashboard').getBoundingClientRect();
					const channels = document.getElementById('playback-channels').getBoundingClientRect();
					const isWrapped = chart.top >= transport.bottom + 10;
					check(Math.abs(dashboard.left - channels.left) < 1 && Math.abs(dashboard.right - channels.right) < 1, 'Playback dashboard must align with both edges of the channel keyboards');
					check(dashboard.width <= 870, 'Playback dashboard must share the keyboard maximum width');
					check(width >= 560 ? chart.left >= transport.right + 10 : isWrapped, 'Playback spectrum must sit to the right or wrap below on narrow panels');
					if (isWrapped) {
						check(Math.abs(transport.left - dashboard.left) < 1 && Math.abs(transport.right - dashboard.right) < 1, 'Wrapped playback controls must expand to the dashboard width');
					}
					check((isWrapped || transport.width <= 430) && chart.width <= width, 'Playback controls and spectrum must fit their panel');
					const pixels = context.getImageData(0, 0, spectrum.width, spectrum.height).data;
					let signal = 0;
					for (let index = 0; index < pixels.length; index += 4) { if (pixels[index] > 180 && pixels[index + 1] > 100 && pixels[index + 2] < 150) { signal++; } }
					check(signal > 20, 'Playback spectrum must draw a visible peak');
				}
				const beforeHidden = playbackReads; playbackSection.hidden = true; await wait();
				check(playbackReads === beforeHidden, 'Hidden Playback tab must stop analysing');
				playbackSection.hidden = false; await wait(); check(playbackReads > beforeHidden, 'Playback tab must restart analysing');
				playback.setConnected(false); check(playbackRoot.dataset.state === 'disconnected', 'Stopping Playback must clear its spectrum');
			} finally { playback.dispose(); }
			api.postMessage({ type: 'monitorResult' });
		} catch (error) { api.postMessage({ type: 'monitorFailure', error: String(error) }); }
		finally { monitors.dispose(); }
		</script>`;
		panel.webview.html = template.replaceAll('{{cspSource}}', panel.webview.cspSource).replaceAll('{{nonce}}', nonce)
			.replaceAll('{{styleUri}}', panel.webview.asWebviewUri(vscode.Uri.joinPath(media, 'voice.css')).toString())
			.replace(/<script type="module"[^>]*src="\{\{scriptUri\}\}"[^>]*><\/script>/, probe);
		const timer = setTimeout(() => rejectResult(new Error('Audio monitor Webview timed out')), 10000);
		try { await result; } finally { clearTimeout(timer); listener.dispose(); panel.dispose(); }
	});
	test('Webview audio PCM arrives as a transferable ArrayBuffer', async function () {
		this.timeout(15000);
		const panel = vscode.window.createWebviewPanel('mmlx.audioTransportTest', 'mmlx Audio Transport Test', vscode.ViewColumn.Beside,
			{ enableScripts: true, retainContextWhenHidden: true });
		let ready!: () => void;
		let received!: (message: { tag: string; isBuffer: boolean; byteLength: number; sample: number }) => void;
		const initialized = new Promise<void>(resolve => { ready = resolve; });
		const response = new Promise<{ tag: string; isBuffer: boolean; byteLength: number; sample: number }>(resolve => { received = resolve; });
		const listener = panel.webview.onDidReceiveMessage(message => {
			if (message.type === 'ready') { ready(); }
			else if (message.type === 'pcmProbe') { received(message); }
		});
		const nonce = randomUUID();
		panel.webview.html = `<!DOCTYPE html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}';"></head><body>
			<script nonce="${nonce}">
			const api = acquireVsCodeApi();
			window.addEventListener('message', event => {
				const pcm = event.data.pcm;
				api.postMessage({ type: 'pcmProbe', tag: Object.prototype.toString.call(pcm), isBuffer: pcm instanceof ArrayBuffer,
					byteLength: pcm.byteLength, sample: new Float32Array(pcm)[0] });
			});
			api.postMessage({ type: 'ready' });
			</script></body></html>`;
		try {
			await initialized;
			const pcm = new Float32Array(1024); pcm[0] = 0.25;
			assert.ok(await panel.webview.postMessage({ pcm: pcm.buffer }));
			const message = await response;
			assert.strictEqual(message.tag, '[object ArrayBuffer]');
			assert.ok(message.isBuffer, 'PCM buffer must pass the Webview realm check');
			assert.strictEqual(message.byteLength, 4096);
			assert.strictEqual(message.sample, 0.25);
		} finally { listener.dispose(); panel.dispose(); }
	});
	test('YM2151 panel keeps output connected while hidden and releases keyboard notes', async function () {
		this.timeout(60000);
		const extension = vscode.extensions.all.find(extension => extension.packageJSON.name === 'mmlx-lsp');
		assert.ok(extension);
		const document = await vscode.workspace.openTextDocument({ language: 'mmlx', content: '@0 = {\n' + '31,0,0,15,0,32,0,1,0,0,0,\n'.repeat(4) + '7,0,15\n}\nA t120 l8 o5 c4\nA @1 d4\n' });
		const editor = await vscode.window.showTextDocument(document);
		const context = { extensionUri: extension.extensionUri, subscriptions: [] as vscode.Disposable[] };
		const messages = new vscode.EventEmitter<unknown>();
		const visibility = new vscode.EventEmitter<void>();
		const disposed = new vscode.EventEmitter<void>();
		const notifications: string[] = [];
		const highlightWarnings: string[] = [];
		const showErrorMessage = vscode.window.showErrorMessage;
		const showWarningMessage = vscode.window.showWarningMessage;
		type Update = { type: string; id?: number; connected?: boolean; connecting?: boolean; pcm?: ArrayBuffer;
			voice?: unknown; name?: string | null; playing?: boolean; error?: boolean; retained?: boolean; mml?: string;
			tempo?: string; length?: string; octave?: number; volume?: string[]; gate?: string; pan?: string; locked?: boolean;
			opmLfo?: string[]; tooLong?: boolean };
		const updates: Update[] = [];
		const changed = new vscode.EventEmitter<Update>();
		const voice = { number: 0, name: 'Grand Piano', algorithm: 7, feedback: 0, operatorMask: 15, position: { line: 0, character: 0 },
			parameterRanges: [], range: { start: { line: 0, character: 0 }, end: { line: 6, character: 1 } },
			operators: Array.from({ length: 4 }, () => ({ ar: 31, d1r: 0, d2r: 0, rr: 15, d1l: 0, tl: 32, ks: 0, mul: 1, dt1: 0, dt2: 0, ame: 0 })) };
		let chipStateMml = 'MH0,200,64,0,5,0,1 t160 l32 o6 v12 q6 p2 c8';
		let chipState = { tempo: 't160', length: 'l32', octave: 6, volume: ['v12'], gate: 'q6', pan: 'p2',
			opmLfo: ['MH0,200,64,0,5,0,1'] };
		const stateRequests: { source: string; initialState?: MmlPlaybackStateScan['state'] }[] = [];
		let voiceRequests = 0;
		const client = { isRunning: () => true, sendRequest: async (method: string, params: {
			source?: string; offset?: number; initialState?: MmlPlaybackStateScan['state']
		}) => {
			if (method !== 'mmlx/playbackState') { voiceRequests++; return voice; }
			const source = params.source ?? '';
			stateRequests.push({ source, initialState: params.initialState });
			const initial = params.initialState ?? {};
			const scan = (state: MmlPlaybackStateScan['state'], flags: Partial<Omit<MmlPlaybackStateScan, 'state'>> = {}) =>
				playbackStateScan(state, flags);
			if (source === 'invalid???') { return null; }
			if (source === `A ${chipStateMml}`) {
				return scan({ ...initial, ...chipState },
					{ hasTempo: true, hasLength: true, hasOctave: true, hasVolume: true, hasGate: true, hasPan: true,
						hasOpmLfo: true });
			}
			if (source === 'A @1 d4') { return scan(initial); }
			if (source === 'A t120 l8 o5 c4') {
				return scan({ ...initial, tempo: 't120', length: 'l8', octave: 5 },
					{ hasTempo: true, hasLength: true, hasOctave: true });
			}
			if (source === 'A t140 l16 o3 f4') {
				return scan({ ...initial, tempo: 't140', length: 'l16', octave: 3 },
					{ hasTempo: true, hasLength: true, hasOctave: true });
			}
			if (source === 'A g4') { return scan(initial); }
			if (source === firstStatefulLine) {
				return scan({ ...initial, tempo: 't80', length: 'l16', octave: 4, volume: ['v15'], gate: 'q8' },
					{ hasTempo: true, hasLength: true, hasOctave: true, hasVolume: true, hasGate: true });
			}
			if (source === secondStatefulLine) {
				return scan({ ...initial, gate: 'q8' }, { hasGate: true });
			}
			if (source === lfoSelection) {
				return scan(lfoSelectionState, { hasTempo: true, hasOctave: true, hasVolume: true, hasGate: true });
			}
			if (source === document.getText()) {
				const before = source.slice(0, params.offset ?? 0);
				return scan(before.includes('A t120 l8 o5 c4') ? { tempo: 't120', length: 'l8', octave: 5 } : {});
			}
			return scan(initial);
		},
			code2ProtocolConverter: { asTextDocumentPositionParams: () => ({}) } } as unknown as LanguageClient;
		const provider = new VoiceViewProvider(context as unknown as vscode.ExtensionContext, () => client,
			async () => [], async () => [], undefined, await Wasm.load());
		const view = { visible: true, title: 'mmlx', badge: undefined as vscode.ViewBadge | undefined,
			onDidChangeVisibility: visibility.event, onDidDispose: disposed.event,
			webview: { cspSource: 'https://test.invalid', asWebviewUri: (uri: vscode.Uri) => uri,
				onDidReceiveMessage: messages.event, postMessage: (message: Update) => {
					updates.push(message); changed.fire(message); return Promise.resolve(true);
				} } };
		function waitFor(predicate: (message: Update) => boolean, after = 0): Promise<Update> {
			const existing = updates.slice(after).find(predicate);
			if (existing) { return Promise.resolve(existing); }
			return new Promise((resolve, reject) => {
				const subscription = changed.event(message => { if (predicate(message)) { clearTimeout(timer); subscription.dispose(); resolve(message); } });
				const timer = setTimeout(() => { subscription.dispose(); reject(new Error('Panel audio timed out')); }, 10000);
			});
		}
		try {
			vscode.window.showErrorMessage = ((message: string) => {
				notifications.push(message);
				return Promise.resolve(undefined);
			}) as typeof showErrorMessage;
			vscode.window.showWarningMessage = ((message: string) => {
				highlightWarnings.push(message);
				return Promise.resolve(undefined);
			}) as typeof showWarningMessage;
			await provider.resolveWebviewView(view as unknown as vscode.WebviewView);
			const initialVoice = await waitFor(message => message.type === 'voice' && !!message.voice);
			assert.strictEqual(initialVoice.name, 'Grand Piano');
			assert.strictEqual(typeof initialVoice.voice === 'object' && initialVoice.voice !== null
				? Object.hasOwn(initialVoice.voice, 'name') : false, false);
			const voiceRequestsBeforeLock = voiceRequests;
			const lockStart = updates.length;
			messages.fire({ type: 'toggleVoiceLock' });
			const lockedVoice = await waitFor(message => message.type === 'voice' && message.locked === true, lockStart);
			assert.strictEqual(lockedVoice.retained, true, 'Locking forces the displayed voice into Retained');
			editor.selection = new vscode.Selection(8, 0, 8, document.lineAt(8).text.length);
			await new Promise(resolve => setTimeout(resolve, 140));
			assert.strictEqual(voiceRequests, voiceRequestsBeforeLock, 'Cursor movement must not replace a locked voice');
			const unlockStart = updates.length;
			provider.toggleVoiceLock();
			await waitFor(message => message.type === 'voice' && message.locked === false, unlockStart);
			await new Promise(resolve => setTimeout(resolve, 140));
			assert.ok(voiceRequests > voiceRequestsBeforeLock, 'Unlocking resumes cursor-based voice updates');
			const selectedMmlStart = updates.length;
			editor.selection = new vscode.Selection(1, 0, 2, 3);
			const selectedMml = document.getText(editor.selection);
			assert.strictEqual((await waitFor(message => message.type === 'editorSelection' && !!message.mml, selectedMmlStart)).mml, selectedMml,
				'Editor selection is synchronized exactly, including line breaks');
			const selectedVoiceStart = updates.length;
			editor.selection = new vscode.Selection(8, 0, 8, document.lineAt(8).text.length);
			const selectedWithVoice = await waitFor(message => message.type === 'editorSelection'
				&& message.mml === 'A @1 d4', selectedVoiceStart);
			assert.strictEqual(selectedWithVoice.tempo, 't120',
				'Selection playback receives the last tempo set before its selection');
			assert.strictEqual(selectedWithVoice.length, 'l8',
				'Selection playback receives the last default length set before its selection');
			assert.strictEqual(selectedWithVoice.octave, 5,
				'Selection playback receives the current octave before its selection');
			const clearSelectionStart = updates.length;
			editor.selection = new vscode.Selection(0, 0, 0, 0);
			assert.strictEqual((await waitFor(message => message.type === 'editorSelection' && !message.mml, clearSelectionStart)).mml, '',
				'Clearing the editor selection disables selection playback');
			assert.strictEqual(view.title, 'mmlx');
			assert.strictEqual(view.badge, undefined);
			messages.fire({ type: 'setOutputConnection', target: 'keyboard', mode: 'emulation', connected: true, sampleRate: 48000, id: 1 });
			await waitFor(message => message.type === 'outputConnection' && message.id === 1 && message.connected === true);
			assert.strictEqual(view.title, 'mmlx [Connected]');
			assert.deepStrictEqual(view.badge, { value: 1, tooltip: 'Connected: YM2151 (ymfm)' });
			messages.fire({ type: 'emulationNote', event: 'noteOn', note: 60, velocity: 100, id: 1 });
			messages.fire({ type: 'emulationNote', event: 'pitchBend', value: 10240, id: 1 });
			messages.fire({ type: 'emulationNote', event: 'noteOn', note: 64, velocity: 100, id: 1 });
			messages.fire({ type: 'emulationRender', blocks: 4, id: 1 });
			const pcm = (await waitFor(message => message.type === 'emulationPcm'
				&& updates.filter(update => update.type === 'emulationPcm').length === 4)).pcm;
			assert.ok(pcm instanceof ArrayBuffer); assert.strictEqual(pcm.byteLength, 4096);
			assert.ok(new Float32Array(pcm).some(value => Math.abs(value) > 0.0001));
			const start = updates.length;
			messages.fire({ type: 'setOutputConnection', target: 'playback', connected: false });
			messages.fire({ type: 'emulationRender', blocks: 1, id: 1 });
			await waitFor(message => message.type === 'emulationPcm', start);
			const hiddenStart = updates.length;
			view.visible = false; visibility.fire();
			assert.strictEqual(view.title, 'mmlx [Connected]');
			assert.deepStrictEqual(view.badge, { value: 1, tooltip: 'Connected: YM2151 (ymfm)' });
			messages.fire({ type: 'emulationRender', blocks: 4, id: 1 });
			const released = (await waitFor(message => message.type === 'emulationPcm'
				&& updates.slice(hiddenStart).filter(update => update.type === 'emulationPcm').length === 4, hiddenStart)).pcm;
			assert.ok(released instanceof ArrayBuffer);
			assert.ok(new Float32Array(released).every(value => Math.abs(value) < 0.0001), 'Hidden view must release screen-keyboard notes');
			assert.ok(!updates.slice(hiddenStart).some(message => message.type === 'outputConnection' && !message.connected && !message.connecting));
			view.visible = true; visibility.fire();
			const resumedStart = updates.length;
			messages.fire({ type: 'emulationNote', event: 'noteOn', note: 64, velocity: 100, id: 1 });
			messages.fire({ type: 'emulationRender', blocks: 1, id: 1 });
			const resumed = (await waitFor(message => message.type === 'emulationPcm', resumedStart)).pcm;
			assert.ok(resumed instanceof ArrayBuffer);
			assert.ok(new Float32Array(resumed).some(value => Math.abs(value) > 0.0001), 'Showing view must allow notes without reconnecting');
			const testStart = updates.length;
			messages.fire({ type: 'voiceTestAction', action: 'play', mml: 'y24,128 o4 c1', id: 1 });
			await waitFor(message => message.type === 'voiceTest' && message.playing === true, testStart);
			const testAudioStart = updates.length;
			messages.fire({ type: 'emulationRender', blocks: 4, id: 1 });
			await waitFor(message => message.type === 'emulationPcm', testAudioStart);
			const testStop = updates.length;
			messages.fire({ type: 'voiceTestAction', action: 'stop', id: 1 });
			await waitFor(message => message.type === 'voiceTest' && message.playing === false, testStop);
			const multilineTestStart = updates.length;
			messages.fire({ type: 'voiceTestAction', action: 'playSelection', mml: 'y24,128\no4 c1', id: 1 });
			await waitFor(message => message.type === 'voiceTest' && message.playing === true, multilineTestStart);
			const multilineTestStop = updates.length;
			messages.fire({ type: 'voiceTestAction', action: 'stop', id: 1 });
			await waitFor(message => message.type === 'voiceTest' && message.playing === false, multilineTestStop);
			editor.selection = new vscode.Selection(8, 0, 8, document.lineAt(8).text.length);
			const selectionPlaybackStart = updates.length;
			await provider.playEditorSelection();
			await waitFor(message => message.type === 'voiceTest' && message.playing === true, selectionPlaybackStart);
			const selectionAudioStart = updates.length;
			messages.fire({ type: 'emulationRender', blocks: 4, id: 1 });
			const selectionPcm = (await waitFor(message => message.type === 'emulationPcm'
				&& updates.slice(selectionAudioStart).filter(update => update.type === 'emulationPcm').length === 4,
			selectionAudioStart)).pcm;
			assert.ok(selectionPcm instanceof ArrayBuffer
				&& new Float32Array(selectionPcm).some(value => Math.abs(value) > 0.0001),
			'Selection shortcut renders audio through the connected output');
			const selectionTracker = (provider as unknown as { selectionPlaybackSources?: PlaybackSourceTracker }).selectionPlaybackSources;
			for (let attempt = 0; attempt < 100
				&& !selectionTracker?.ranges.some(range => document.getText(range) === 'd4'); attempt++) {
				await new Promise(resolve => setTimeout(resolve, 20));
			}
			assert.ok(selectionTracker?.ranges.some(range => document.getText(range) === 'd4'),
				'Selection playback highlights the corresponding MML note');
			assert.deepStrictEqual(highlightWarnings, [], 'Selection source tracing succeeds without warnings');
			editor.selection = new vscode.Selection(editor.selection.active, editor.selection.active);
			const selectionPlaybackStop = updates.length;
			await provider.playEditorSelection();
			await waitFor(message => message.type === 'voiceTest' && message.playing === false, selectionPlaybackStop);
			assert.strictEqual(selectionTracker?.ranges.length, 0, 'Stopping without a selection clears its MML highlight');
			assert.strictEqual(view.title, 'mmlx [Connected]');
			const invalidStart = updates.length;
			messages.fire({ type: 'voiceTestAction', action: 'play', mml: 'invalid???', id: 1 });
			await waitFor(message => message.type === 'voiceTest' && message.error === true, invalidStart);
			assert.ok(notifications.includes('FM Voice Chip State MML playback failed.'));
			const invalidSelectionStart = updates.length;
			messages.fire({ type: 'voiceTestAction', action: 'playSelection', mml: 'invalid???', id: 1 });
			await waitFor(message => message.type === 'voiceTest' && message.error === true, invalidSelectionStart);
			assert.ok(notifications.includes('FM Voice selection playback failed.'));
			editor.selection = new vscode.Selection(8, 0, 8, 0);
			const resetStart = updates.length;
			await provider.resetSoundChip();
			assert.ok(updates.slice(resetStart).some(message => message.type === 'outputResetting'),
				'Reset command immediately marks the sound-chip controls as busy');
			await waitFor(message => message.type === 'outputReset' && message.connected === true, resetStart);
			const clearedSelectionStart = updates.length;
			editor.selection = new vscode.Selection(8, 0, 8, document.lineAt(8).text.length);
			const clearedSelectionState = await waitFor(message => message.type === 'editorSelection' && message.mml === 'A @1 d4', clearedSelectionStart);
			assert.strictEqual(clearedSelectionState.tempo, undefined, 'Reset clears inherited tempo');
			assert.strictEqual(clearedSelectionState.length, undefined, 'Reset clears inherited default length');
			assert.strictEqual(clearedSelectionState.octave, undefined, 'Reset clears inherited octave');
			editor.selection = new vscode.Selection(7, 0, 7, document.lineAt(7).text.length);
			const firstSelectionStart = updates.length;
			await provider.playEditorSelection();
			await waitFor(message => message.type === 'voiceTest' && message.playing === true, firstSelectionStart);
			const firstSelectionStop = updates.length;
			await provider.playEditorSelection();
			await waitFor(message => message.type === 'voiceTest' && message.playing === false, firstSelectionStop);
			editor.selection = new vscode.Selection(8, 0, 8, document.lineAt(8).text.length);
			const inheritedSelectionStart = updates.length;
			const inheritedSelectionState = await waitFor(message => message.type === 'editorSelection'
				&& message.mml === 'A @1 d4', inheritedSelectionStart);
			assert.strictEqual(inheritedSelectionState.tempo, 't120', 'A played selection restores tempo state after reset');
			assert.strictEqual(inheritedSelectionState.length, 'l8', 'A played selection restores default length after reset');
			assert.strictEqual(inheritedSelectionState.octave, 5, 'A played selection restores octave state after reset');
			const append = new vscode.WorkspaceEdit();
			const appendedOffset = document.getText().length;
			const appendedStateLength = 'A t140 l16 o3 f4\n'.length;
			append.insert(document.uri, document.positionAt(appendedOffset), 'A t140 l16 o3 f4\nA g4\n');
			assert.ok(await vscode.workspace.applyEdit(append));
			const restoredPosition = document.positionAt(appendedOffset + appendedStateLength);
			const restoredLineLength = document.lineAt(restoredPosition.line).text.length;
			const stateCommandPosition = document.positionAt(appendedOffset);
			const stateCommandLength = document.lineAt(stateCommandPosition.line).text.length;
			editor.selection = new vscode.Selection(stateCommandPosition.line, 0, stateCommandPosition.line, stateCommandLength);
			const stateCommandStart = updates.length;
			await provider.playEditorSelection();
			await waitFor(message => message.type === 'voiceTest' && message.playing === true, stateCommandStart);
			const stateCommandStop = updates.length;
			await provider.playEditorSelection();
			await waitFor(message => message.type === 'voiceTest' && message.playing === false, stateCommandStop);
			const restoredSelectionStart = updates.length;
			editor.selection = new vscode.Selection(restoredPosition.line, 0, restoredPosition.line, restoredLineLength);
			const restoredSelectionState = await waitFor(message => message.type === 'editorSelection' && message.mml === 'A g4', restoredSelectionStart);
			assert.strictEqual(restoredSelectionState.tempo, 't140', 'Later playback updates tempo state');
			assert.strictEqual(restoredSelectionState.length, 'l16', 'Later playback updates default-length state');
			assert.strictEqual(restoredSelectionState.octave, 3, 'Later playback updates octave state');
			const statefulOffset = document.getText().length;
			const statefulAppend = new vscode.WorkspaceEdit();
			statefulAppend.insert(document.uri, document.positionAt(statefulOffset), `${firstStatefulLine}\n${secondStatefulLine}\n`);
			assert.ok(await vscode.workspace.applyEdit(statefulAppend));
			const firstStatefulPosition = document.positionAt(statefulOffset);
			editor.selection = new vscode.Selection(firstStatefulPosition.line, 0, firstStatefulPosition.line,
				document.lineAt(firstStatefulPosition.line).text.length);
			const firstStatefulStart = updates.length;
			await provider.playEditorSelection();
			await waitFor(message => message.type === 'voiceTest' && message.playing === true, firstStatefulStart);
			const firstStatefulStop = updates.length;
			await provider.playEditorSelection();
			await waitFor(message => message.type === 'voiceTest' && message.playing === false, firstStatefulStop);
			const secondStatefulPosition = document.positionAt(statefulOffset + firstStatefulLine.length + 1);
			const secondStatefulStart = updates.length;
			editor.selection = new vscode.Selection(secondStatefulPosition.line, 0, secondStatefulPosition.line,
				document.lineAt(secondStatefulPosition.line).text.length);
			const secondState = await waitFor(message => message.type === 'editorSelection'
				&& message.mml === secondStatefulLine, secondStatefulStart);
			assert.deepStrictEqual(secondState.volume, ['v15']);
			assert.strictEqual(secondState.gate, 'q8');
			assert.strictEqual(secondState.tempo, 't80');
			assert.strictEqual(secondState.length, 'l16');
			assert.strictEqual(secondState.octave, 4);
			const secondStatefulPlayStart = updates.length;
			await provider.playEditorSelection();
			await waitFor(message => message.type === 'voiceTest' && message.playing === true, secondStatefulPlayStart);
			const secondStatefulAudioStart = updates.length;
			messages.fire({ type: 'emulationRender', blocks: 4, id: 1 });
			const secondStatefulPcm = await waitFor(message => message.type === 'emulationPcm'
				&& updates.slice(secondStatefulAudioStart).filter(update => update.type === 'emulationPcm').length === 4,
			secondStatefulAudioStart);
			assert.ok(secondStatefulPcm.pcm instanceof ArrayBuffer
				&& new Float32Array(secondStatefulPcm.pcm).some(value => Math.abs(value) > 0.0001),
			'The second selection remains audible after inheriting the first selection volume and gate');
			const secondStatefulStop = updates.length;
			await provider.playEditorSelection();
			await waitFor(message => message.type === 'voiceTest' && message.playing === false, secondStatefulStop);

			const chipStateStart = updates.length;
			messages.fire({ type: 'voiceTestAction', action: 'play', mml: chipStateMml, id: 1 });
			await waitFor(message => message.type === 'voiceTest' && message.playing === true, chipStateStart);
			const chipStateRequest = [...stateRequests].reverse().find(request => request.source === `A ${chipStateMml}`);
			assert.deepStrictEqual(chipStateRequest?.initialState, {
				tempo: 't80', length: 'l16', octave: 4, volume: ['v15'], gate: 'q8'
			}, 'Chip State MML analysis starts with the state already retained by the output');
			const chipStateStop = updates.length;
			messages.fire({ type: 'voiceTestAction', action: 'stop', id: 1 });
			await waitFor(message => message.type === 'voiceTest' && message.playing === false, chipStateStop);
			chipStateMml = 'MH0,200,64,0,5,0,1 t180 l32 o6 v12 q6 p2 c8';
			chipState = { ...chipState, tempo: 't180' };
			const updatedChipStateStart = updates.length;
			messages.fire({ type: 'voiceTestAction', action: 'play', mml: chipStateMml, id: 1 });
			await waitFor(message => message.type === 'voiceTest' && message.playing === true, updatedChipStateStart);
			const updatedChipStateRequest = [...stateRequests].reverse().find(request => request.source === `A ${chipStateMml}`);
			assert.strictEqual(updatedChipStateRequest?.initialState?.tempo, 't160',
				'Updated Chip State MML starts from the previously retained tempo');
			const updatedChipStateStop = updates.length;
			messages.fire({ type: 'voiceTestAction', action: 'stop', id: 1 });
			await waitFor(message => message.type === 'voiceTest' && message.playing === false, updatedChipStateStop);
			const updatedResetStart = updates.length;
			await provider.resetSoundChip();
			await waitFor(message => message.type === 'outputReset' && message.connected === true, updatedResetStart);
			const resetChipStateStart = updates.length;
			messages.fire({ type: 'voiceTestAction', action: 'play', mml: chipStateMml, id: 1 });
			await waitFor(message => message.type === 'voiceTest' && message.playing === true, resetChipStateStart);
			const resetChipStateRequest = [...stateRequests].reverse().find(request => request.source === `A ${chipStateMml}`);
			assert.deepStrictEqual(resetChipStateRequest?.initialState, {},
				'Chip State MML state is rebuilt after a sound-chip reset');
			const resetChipStateStop = updates.length;
			messages.fire({ type: 'voiceTestAction', action: 'stop', id: 1 });
			await waitFor(message => message.type === 'voiceTest' && message.playing === false, resetChipStateStop);

			editor.selection = new vscode.Selection(0, 0, 0, 0);
			await waitFor(message => message.type === 'editorSelection' && !message.mml);
			const chipInheritedStart = updates.length;
			editor.selection = new vscode.Selection(secondStatefulPosition.line, 0, secondStatefulPosition.line,
				document.lineAt(secondStatefulPosition.line).text.length);
			const chipInheritedState = await waitFor(message => message.type === 'editorSelection'
				&& message.mml === secondStatefulLine, chipInheritedStart);
			assert.strictEqual(chipInheritedState.tempo, chipState.tempo);
			assert.strictEqual(chipInheritedState.length, chipState.length);
			assert.strictEqual(chipInheritedState.octave, chipState.octave);
			assert.deepStrictEqual(chipInheritedState.volume, chipState.volume);
			assert.strictEqual(chipInheritedState.gate, chipState.gate);
			assert.strictEqual(chipInheritedState.pan, chipState.pan);
			assert.deepStrictEqual(chipInheritedState.opmLfo, chipState.opmLfo);
			const chipSelectionRequestStart = stateRequests.length;
			const chipSelectionStart = updates.length;
			await provider.playEditorSelection();
			await waitFor(message => message.type === 'voiceTest' && message.playing === true, chipSelectionStart);
			const chipSelectionRequest = stateRequests.slice(chipSelectionRequestStart)
				.find(request => request.source === secondStatefulLine);
			assert.deepStrictEqual(chipSelectionRequest?.initialState, chipState,
				'Chip State MML state is passed to the Rust parser and selection-playback source');
			const chipSelectionAudioStart = updates.length;
			messages.fire({ type: 'emulationRender', blocks: 4, id: 1 });
			const chipSelectionPcm = await waitFor(message => message.type === 'emulationPcm'
				&& updates.slice(chipSelectionAudioStart).filter(update => update.type === 'emulationPcm').length === 4,
			chipSelectionAudioStart);
			assert.ok(chipSelectionPcm.pcm instanceof ArrayBuffer
				&& new Float32Array(chipSelectionPcm.pcm).some(value => Math.abs(value) > 0.0001),
			'Selection playback renders through the sound source with Chip State MML state');
			const chipSelectionStop = updates.length;
			await provider.playEditorSelection();
			await waitFor(message => message.type === 'voiceTest' && message.playing === false, chipSelectionStop);
			assert.strictEqual(view.title, 'mmlx [Connected]');
			assert.ok(!updates.slice(invalidStart).some(message => message.type === 'outputConnection' && !message.connected));
			messages.fire({ type: 'setOutputConnection', target: 'keyboard', connected: false, id: 1 });
			await waitFor(message => message.type === 'outputConnection' && message.id === 1 && !message.connected && !message.connecting, resumedStart);
			assert.strictEqual(view.title, 'mmlx');
			assert.strictEqual(view.badge, undefined);
		} finally {
			vscode.window.showWarningMessage = showWarningMessage;
			vscode.window.showErrorMessage = showErrorMessage;
			provider.dispose();
			for (const subscription of context.subscriptions) { subscription.dispose(); }
			messages.dispose(); visibility.dispose(); disposed.dispose(); changed.dispose();
		}
	});
	test('Playback controls preserve their display during startup and delay the loading indicator', async function () {
		this.timeout(5000);
		const extension = vscode.extensions.all.find(extension => extension.packageJSON.name === 'mmlx-lsp');
		assert.ok(extension);
		const { createPlaybackControls } = await import(path.join(extension.extensionUri.fsPath, 'assets', 'webview', 'playbackControls.js'));
		function createElement() {
			const attributes = new Map<string, string>();
			const classes = new Set<string>();
			return {
				value: '', textContent: '', title: '', disabled: false, hidden: false, attributes,
				classList: {
					toggle(name: string, enabled: boolean) { if (enabled) { classes.add(name); } else { classes.delete(name); } },
					contains(name: string) { return classes.has(name); }
				},
				setAttribute(name: string, value: string) { attributes.set(name, value); },
				addEventListener() { return; }
			};
		}
		const elements = new Map<string, ReturnType<typeof createElement>>();
		const root = Object.assign(createElement(), {
			querySelector(selector: string) {
				let element = elements.get(selector);
				if (!element) { element = createElement(); elements.set(selector, element); }
				return element;
			}
		});
		const controls = createPlaybackControls(root);
		controls.setMode('emulation');
		const play = root.querySelector('#playback-play');
		const cursor = root.querySelector('#playback-cursor');
		const time = root.querySelector('#playback-time');
		const status = root.querySelector('[role="status"]');
		const playing = { available: true, source: 'example.mml', playing: true, position: 42 };
		try {
			controls.render(playing);
			assert.strictEqual(status.attributes.get('data-state'), 'playing');
			controls.render({ ...playing, playing: false, paused: true });
			assert.strictEqual(status.textContent, 'Paused');
			assert.strictEqual(status.attributes.get('data-state'), 'paused');
			assert.strictEqual(play.title, 'Resume');
			assert.strictEqual(time.textContent, '0:42');
			controls.render(playing);
			controls.render({ ...playing, playing: false, loading: true, startAction: 'playFromCursor', position: 0 });
			controls.render({ ...playing, playing: false, loading: true, position: 90 });
			assert.strictEqual(root.attributes.get('aria-busy'), 'true');
			assert.strictEqual(play.title, 'Pause');
			assert.strictEqual(time.textContent, '0:42');
			assert.strictEqual(status.textContent, 'Playing');
			assert.strictEqual(cursor.classList.contains('is-loading'), false);
			await new Promise(resolve => setTimeout(resolve, 180));
			assert.strictEqual(cursor.classList.contains('is-loading'), true);
			assert.strictEqual(play.classList.contains('is-loading'), false);
			assert.strictEqual(status.textContent, 'Preparing');
			assert.strictEqual(status.attributes.get('data-state'), 'preparing');
			controls.render({ ...playing, position: 80 });
			assert.strictEqual(cursor.classList.contains('is-loading'), false);
			assert.strictEqual(root.attributes.get('aria-busy'), 'false');
			const stopped = { ...playing, playing: false, position: 0 };
			controls.render(stopped);
			controls.render({ ...stopped, loading: true, startAction: 'play' });
			assert.strictEqual(status.textContent, 'Stopped');
			controls.render({ ...playing, position: 0 });
			await new Promise(resolve => setTimeout(resolve, 180));
			assert.strictEqual(play.classList.contains('is-loading'), false);
			assert.strictEqual(status.textContent, 'Playing');
			controls.render({ ...playing, loading: true, startAction: 'playFromCursor' });
			controls.render(stopped);
			await new Promise(resolve => setTimeout(resolve, 180));
			assert.strictEqual(cursor.classList.contains('is-loading'), false);
			assert.strictEqual(status.textContent, 'Stopped');
			controls.render(playing);
			controls.render({ ...playing, finished: true });
			assert.strictEqual(root.classList.contains('is-finishing'), true);
			assert.strictEqual(play.title, 'Pause');
			assert.strictEqual(play.disabled, true);
			assert.strictEqual(cursor.disabled, false);
			assert.strictEqual(time.textContent, '0:42');
			controls.render({ ...stopped, position: 42 });
			assert.strictEqual(root.classList.contains('is-finishing'), false);
			assert.strictEqual(play.title, 'Play');
			assert.strictEqual(play.disabled, false);
			assert.strictEqual(cursor.disabled, false);
			assert.strictEqual(time.textContent, '0:42');
			assert.strictEqual(status.attributes.get('data-state'), 'stopped');
		} finally { controls.render(null); }
	});

	test('NanoDrive8 playback source highlights follow the hardware clock without browser audio', async function () {
		this.timeout(20000);
		const extension = vscode.extensions.all.find(extension => extension.packageJSON.name === 'mmlx-lsp'); assert.ok(extension);
		const context = { extensionUri: extension.extensionUri, subscriptions: [] as vscode.Disposable[] };
		const document = await vscode.workspace.openTextDocument({ language: 'mmlx', content: playbackSource.replace('l8 cdef', 'l4 cde') });
		await vscode.window.showTextDocument(document);
		const folder = vscode.workspace.workspaceFolders?.[0]; assert.ok(folder);
		const configuration = vscode.workspace.getConfiguration('mmlx', folder.uri);
		const originalConnection = configuration.inspect<string>('serial.connection')?.workspaceFolderValue;
		await configuration.update('serial.connection', 'test', vscode.ConfigurationTarget.WorkspaceFolder);
		const messages = new vscode.EventEmitter<unknown>(); const events = new vscode.EventEmitter<void>();
		const port = new NanoDriveTestPort(); let step = 0; let state: Record<string, unknown> = {}; let serial: Record<string, unknown> = {};
		const provider = new VoiceViewProvider(context as unknown as vscode.ExtensionContext, () => undefined,
			async () => [{ path: 'test' }], async () => [], async () => { throw new Error('MIDI is not used'); }, await Wasm.load(), async () => port,
			async params => {
				if (params.operation === 'upload' || params.operation === 'playbackStop') { return null; }
				if (params.operation === 'playbackInfo') { return { audio: false, pdxName: null }; }
				if (params.operation === 'playbackInit') { step = 0; return { audio: false }; }
				if (params.operation === 'playbackNext') {
					const current = step++; const position = Math.max(0, current - 1) * 21676;
					return { bytes: Uint8Array.from([0, ...Buffer.from(JSON.stringify({ command: 'fmBurst', requestId: params.requestId, payload: [8, current === 4 ? 0 : 120] })), 0]),
						fm: true, count: 1, position, synchronize: current === 0, ended: current === 4, keys: [] };
				}
				return nanoDriveTestCodec(params);
			});
		const sources = Reflect.get(provider, 'playbackSources') as PlaybackSourceTracker;
		const connection = Reflect.get(provider, 'nanodrive') as NanoDriveConnection;
		const view = { visible: true, onDidChangeVisibility: events.event, onDidDispose: events.event,
			webview: { cspSource: 'https://test.invalid', asWebviewUri: (uri: vscode.Uri) => uri, onDidReceiveMessage: messages.event,
				options: {}, html: '', postMessage: async (message: Record<string, unknown>) => { if (message.type === 'playback') { state = message; } if (message.type === 'serialSettings') { serial = message; } return true; } }
		} as unknown as vscode.WebviewView;
		async function wait(predicate: () => boolean): Promise<void> {
			for (let count = 0; count < 800 && !predicate(); count++) { await new Promise(resolve => setTimeout(resolve, 5)); }
			assert.ok(predicate(), JSON.stringify(state));
		}
		try {
			await sources.start(document, false);
			await provider.resolveWebviewView(view); await wait(() => state.available === true);
			messages.fire({ type: 'getSerialPorts' }); await wait(() => serial.canConnect === true);
			messages.fire({ type: 'setSerialConnection', connected: true, folder: folder.uri.toString() });
			await wait(() => connection.state.connected);
			messages.fire({ type: 'playbackAction', action: 'play', mode: 'nanodrive8', id: 10, document: document.uri.toString() });
			await wait(() => sources.ranges.some(range => document.getText(range) === 'c'));
			await wait(() => sources.ranges.some(range => document.getText(range) === 'd'));
			assert.ok(Number(state.position) > 0.48, 'Hardware playback position, not generation, advances the editor');
			await wait(() => sources.ranges.some(range => document.getText(range) === 'e'));
			await wait(() => state.finished === true && state.playing === false);
			assert.strictEqual(sources.ranges.length, 0); assert.strictEqual(state.error, '');
		} finally {
			await connection.disconnect(); provider.dispose();
			for (const subscription of context.subscriptions) { subscription.dispose(); }
			messages.dispose(); events.dispose();
			await configuration.update('serial.connection', originalConnection, vscode.ConfigurationTarget.WorkspaceFolder);
		}
	});

	test('Playback source tracker cancels stale initialization and rejects invalid UTF-8 ranges', async () => {
		const document = await vscode.workspace.openTextDocument({ language: 'mmlx', content: ';日本😀\nA c4' });
		let release!: () => void; let entered!: () => void;
		const initializing = new Promise<void>(resolve => { entered = resolve; });
		const delayed = new Promise<void>(resolve => { release = resolve; });
		const errors: string[] = [];
		const worker = { dispose: async () => {}, request: async (params: Parameters<NanoDriveWorker['request']>[0]) => {
			if (params.operation === 'sourceTraceInit') { entered(); await delayed; return { events: [], position: 0, finished: false }; }
			if (params.operation === 'sourceTraceNext') { return { events: [{ position: 0, channel: 0, start: 2, end: 4 }], position: 1, finished: false }; }
			return null;
		} };
		const tracker = new PlaybackSourceTracker(worker, error => errors.push(error));
		try {
			const starting = tracker.start(document, false); await initializing;
			tracker.stop(); release(); await starting; await tracker.setPosition(0);
			assert.strictEqual(tracker.ranges.length, 0, 'A canceled trace cannot restart highlighting');
			assert.deepStrictEqual(errors, []);
			await tracker.start(document, false); await tracker.setPosition(0);
			assert.strictEqual(tracker.ranges.length, 0, 'Non-boundary UTF-8 offsets cannot decorate unrelated text');
			assert.deepStrictEqual(errors, ['Invalid playback source range.']);
		} finally { release(); tracker.dispose(); }
	});

	test('Playback timeline keeps the current display until the latest full trace is ready', async () => {
		let source = '';
		let release!: () => void; let entered!: () => void;
		const delayed = new Promise<void>(resolve => { release = resolve; });
		const slowTrace = new Promise<void>(resolve => { entered = resolve; });
		const worker = { dispose: async () => {}, request: async (params: Parameters<NanoDriveWorker['request']>[0]) => {
			if (params.operation === 'upload') {
				source = new TextDecoder().decode(new Uint8Array(params.bytes));
				return null;
			}
			if (params.operation === 'sourceTraceInit') { return { events: [], position: 0, finished: false }; }
			if (params.operation === 'sourceTraceNext') {
				if (source === 'slow') { entered(); await delayed; }
				const channel = source === 'latest' ? 2 : source === 'slow' ? 1 : 0;
				return { events: [{ position: 0, channel, kind: 'note' as const, start: 0, end: 1 }],
					position: 1, finished: true };
			}
			return null;
		} };
		const updates: number[][] = [];
		const statuses: string[] = [];
		const tracker = new PlaybackTimelineTracker(worker, events => updates.push(events.map(event => event.channel)),
			status => statuses.push(status));
		async function waitFor(predicate: () => boolean): Promise<void> {
			for (let count = 0; count < 300 && !predicate(); count++) { await new Promise(resolve => setTimeout(resolve, 10)); }
			assert.ok(predicate(), `Timed out waiting for timeline update: ${JSON.stringify(statuses)}`);
		}
		try {
			tracker.setSource('first');
			await waitFor(() => updates.some(update => update[0] === 0));
			tracker.setSource('slow');
			await slowTrace;
			assert.deepStrictEqual(updates.at(-1), [0], 'The previous complete timeline stays visible while reprocessing');
			assert.strictEqual(statuses.at(-1), 'Updating timeline…');
			tracker.setSource('latest');
			release();
			await waitFor(() => updates.at(-1)?.[0] === 2);
			assert.deepStrictEqual(updates.at(-1), [2], 'A stale in-flight trace cannot replace the newest result');
			assert.ok(!updates.some(update => update[0] === 1), 'The superseded trace is discarded');
			assert.strictEqual(statuses.at(-1), '');
		} finally { release(); tracker.dispose(); }
	});

	test('Playback timeline WASI trace includes notes and tempo changes', async function () {
		this.timeout(20000);
		const extension = vscode.extensions.all.find(extension => extension.packageJSON.name === 'mmlx-lsp'); assert.ok(extension);
		const worker = new NanoDriveWorker(extension.extensionUri, await Wasm.load());
		let events: PlaybackTimelineEvent[] = [];
		let status = '';
		const tracker = new PlaybackTimelineTracker(worker, value => { events = value; }, value => { status = value; });
		async function waitFor(): Promise<void> {
			for (let count = 0; count < 1500 && (status || !events.length); count++) {
				await new Promise(resolve => setTimeout(resolve, 10));
			}
			assert.ok(events.length && !status, status || 'Timed out waiting for the playback timeline.');
		}
		try {
			tracker.setSource('A t120 o4 c4 t60 d4');
			await waitFor();
			const tempos = events.filter(event => event.kind === 'tempo');
			assert.deepStrictEqual(tempos.map(event => event.tempo), [216, 175]);
			assert.ok(Math.abs(tempos[1].position - 0.49152) < 0.002, 'Tempo change is mapped to its playback time');
			assert.strictEqual(events.filter(event => event.kind === 'note').length, 2);
			const notes = events.filter(event => event.kind === 'note');
			assert.ok(notes.every(event => Number.isInteger(event.start) && Number.isInteger(event.end) && event.end! > event.start!),
				'Timeline notes retain their MML source ranges for cursor mapping');
		} finally { tracker.dispose(); }
	});

	test('Playback source WASI highlights consumed FM and PCM positions, loops and clears on edits', async function () {
		this.timeout(20000);
		const extension = vscode.extensions.all.find(extension => extension.packageJSON.name === 'mmlx-lsp'); assert.ok(extension);
		const worker = new NanoDriveWorker(extension.extensionUri, await Wasm.load());
		const errors: string[] = [];
		const tracker = new PlaybackSourceTracker(worker, message => errors.push(message));
		const source = '; 日本語 😀\n' + playbackSource.replace('A t120 @1 o4 l8 cdef', 'A t120 @1 o4 L c8 r8\nH @1 o5 L d4\nP o1 L r8 c8');
		const document = await vscode.workspace.openTextDocument({ language: 'mmlx', content: source });
		const editor = await vscode.window.showTextDocument(document);
		const selection = editor.selection;
		const tokens = () => tracker.ranges.map(range => document.getText(range));
		try {
			await tracker.start(document, true);
			assert.strictEqual(tracker.ranges.length, 0, 'Compilation and prefetch must not highlight before the playback clock');
			await tracker.setPosition(0);
			assert.deepStrictEqual(tokens().sort(), ['c8', 'd4', 'r8'].sort(), 'FM and PCM highlight together, with correct UTF-8 to UTF-16 conversion');
			assert.deepStrictEqual(tracker.lineRanges.map(range => range.start.line), [...new Set(tracker.ranges.map(range => range.start.line))].sort((first, second) => first - second), 'Every playing FM and PCM line is highlighted once');
			assert.ok(tracker.lineRanges.every(range => range.start.character === 0 && range.isEmpty), 'Whole-line decorations use stable line anchors');
			await tracker.setPosition(0.1);
			assert.ok(tokens().includes('c8'), 'Prefetched next note cannot advance the editor early');
			await tracker.setPosition(0.25);
			assert.deepStrictEqual(tokens().sort(), ['r8', 'd4', 'c8'].sort(), 'The consumed clock follows FM rest and PCM note');
			const paused = tracker.ranges.map(range => [range.start.line, range.start.character, range.end.character]);
			const pausedLines = tracker.lineRanges.map(range => range.start.line);
			await new Promise(resolve => setTimeout(resolve, 40));
			assert.deepStrictEqual(tracker.ranges.map(range => [range.start.line, range.start.character, range.end.character]), paused, 'Without playback clock updates, pause holds the highlights');
			assert.deepStrictEqual(tracker.lineRanges.map(range => range.start.line), pausedLines, 'Pause also holds the playing-line highlights');
			await tracker.setPosition(0.5);
			assert.deepStrictEqual(tokens().sort(), ['c8', 'd4', 'r8'].sort(), 'Native loops return to the original MML ranges');
			assert.deepStrictEqual(editor.selection, selection, 'Playback decorations never move the cursor or selection');
			tracker.stop(); assert.strictEqual(tracker.ranges.length, 0);
			assert.strictEqual(tracker.lineRanges.length, 0, 'Stop clears the line highlights together with the notes');
			const selectedMml = '@1 o4 L c8 r8';
			const selectedStart = document.offsetAt(document.positionAt(source.indexOf(selectedMml)));
			const trace = selectionTraceSource(selectedMml, { tempo: 't120', length: 'l8', octave: 5 },
				playbackStateScan({}, { hasOctave: true }), selectedStart);
			assert.ok(trace.source.includes('@0 = {') && trace.source.includes('A @0 t120 l8')
				&& !trace.source.includes('o5')
				&& trace.source.endsWith('o4 L c8 r8'),
			`Selection trace supplies a voice definition, removes ignored voice selects and inherits only missing state: ${JSON.stringify(trace.source)}`);
			const inheritedTrace = selectionTraceSource('@1 c4', { tempo: 't120', length: 'l8', octave: 5 },
				playbackStateScan({}), selectedStart);
			assert.ok(/A @0 t120 l8 o5\s+c4/.test(inheritedTrace.source),
				'Selection trace inherits default length and octave when the selection does not set them');
			const statefulTrace = selectionTraceSource('B cc<b>c& f4q4g8', {
				tempo: 't80', length: 'l16', octave: 4, volume: ['v15'], gate: 'q8', pan: 'p0',
				opmLfo: ['MH0,200,64,0,5,0,1', 'MHON']
			}, playbackStateScan({}, { hasOctave: true, hasGate: true }), selectedStart);
			assert.ok(statefulTrace.source.includes('B @0 t80 l16 v15 q8 p0 MH0,200,64,0,5,0,1 MHON cc<b>c& f4q4g8'),
				'Selection trace restores volume, gate, pan and hardware LFO state before the selected notes');
			await tracker.start(document, false, trace.source, trace.documentOffsets);
			await tracker.setPosition(0);
			assert.ok(tokens().includes('c8'), `Selection trace maps its first note into the selected source range (${errors.join('; ')})`);
			await tracker.setPosition(0.3);
			assert.ok(tokens().includes('r8'), 'Selection trace advances through the original MML after its inserted tempo');
			tracker.stop();
			await tracker.start(document, false); await tracker.setPosition(0.3);
			assert.ok(tokens().includes('r8'), 'A cursor-style start restores the current spans without displaying old positions');
			await tracker.setPosition(2);
			assert.strictEqual(tracker.ranges.length, 0, 'Track end clears completed ranges');
			assert.strictEqual(tracker.lineRanges.length, 0, 'Completion clears the playing-line highlights');
			await tracker.start(document, true); await tracker.setPosition(0);
			const edit = new vscode.WorkspaceEdit(); edit.insert(document.uri, new vscode.Position(0, 0), '; edit\n');
			assert.ok(await vscode.workspace.applyEdit(edit));
			assert.strictEqual(tracker.ranges.length, 0, 'Editing invalidates the source snapshot immediately');
			assert.strictEqual(tracker.lineRanges.length, 0, 'Editing clears the playing-line highlights');
			await tracker.setPosition(0.5); assert.strictEqual(tracker.ranges.length, 0, 'Stale positions cannot restore invalid ranges');
			assert.deepStrictEqual(errors, []);
		} finally { tracker.dispose(); await worker.dispose(); }
	});

	test('Playback WASI compiles large MML and streams FM and PCM audio with position and completion', async function () {
		this.timeout(20000);
		const extension = vscode.extensions.all.find(extension => extension.packageJSON.name === 'mmlx-lsp');
		assert.ok(extension);
		const changed = new vscode.EventEmitter<void>();
		let state: EmulationState | undefined;
		let progress: PlaybackProgress = { position: 0, finished: false };
		let blocks = 0;
		let energy = 0;
		let channelEnergy = [0, 0];
		const positions: number[] = [];
		const keys: FmKeyEvent[] = [];
		const session = new EmulationSession(extension.extensionUri, await Wasm.load(), value => { state = value; },
			pcm => {
				blocks++; const samples = new Float32Array(pcm);
				energy += samples.reduce((total, sample) => total + Math.abs(sample), 0);
				for (let index = 0; index < samples.length; index++) { channelEnergy[index % 2] += Math.abs(samples[index]); }
				changed.fire();
			},
			value => { progress = value; positions.push(value.position); changed.fire(); }, undefined,
			value => keys.push(...value));
		async function render(): Promise<void> {
			const target = blocks + 4;
			const received = new Promise<void>((resolve, reject) => {
				const subscription = changed.event(() => {
					if (blocks === target) { clearTimeout(timer); subscription.dispose(); resolve(); }
				});
				const timer = setTimeout(() => { subscription.dispose(); reject(new Error(`Playback audio timed out: ${state?.error}`)); }, 4000);
			});
			session.request(4); await received;
		}
		try {
			const source = playbackSource + '; padded MML\n'.repeat(1500);
			assert.ok(source.length > 16384);
			await session.connect(48000, null, { source, looped: false });
			assert.ok(state?.connected, state?.error ?? 'Playback did not initialize');
			assert.strictEqual(blocks, 0);
			assert.strictEqual(progress.position, 0);
			for (let index = 0; index < 50 && !progress.finished; index++) { await render(); }
			assert.ok(progress.finished);
			assert.ok(energy > 1);
			assert.ok(progress.position > 0.9 && progress.position < 1.1);
			assert.ok(positions.every((position, index) => index === 0 || position >= positions[index - 1]));
			assert.deepStrictEqual(keys.filter(event => event.note !== null).map(event => event.note), [60, 62, 64, 65]);
			assert.ok(keys.some(event => event.note === null));
			assert.ok(keys.every(event => event.channel === 0));
			const cursorSource = '; 日本語\n' + playbackSource;
			const cursor = new TextEncoder().encode(cursorSource.slice(0, cursorSource.indexOf('cdef') + 2)).length;
			const beforeCursor = blocks;
			keys.length = 0;
			await session.connect(48000, null, { source: cursorSource, looped: false, cursor });
			assert.ok(state?.connected, state?.error ?? 'Cursor playback did not initialize');
			assert.ok(progress.position > 0.49 && progress.position < 0.51);
			assert.strictEqual(blocks, beforeCursor);
			const cursorPosition = progress.position;
			await render();
			assert.ok(keys.length > 0 && keys.every(event => event.position >= cursorPosition), 'Cursor playback starts with a current snapshot rather than historical keys');
			assert.ok(keys.some(event => event.channel === 0 && event.note === 64));
			await session.connect(44100, null, { source: 'A [c4', looped: false });
			assert.strictEqual(state?.connected, false);
			assert.match(state?.error ?? '', /MML/);
			await session.connect(44100, null, { source: playbackSource, looped: false });
			assert.ok(state?.connected, state?.error);
			await render();
			const pdx = new Uint8Array(768 + 17000);
			const table = new DataView(pdx.buffer);
			table.setUint32(9 * 8, 768); table.setUint32(9 * 8 + 4, 17000); pdx.fill(0x7f, 768);
			const pcmSource = '#pcmfile "drums"\nP p1 F2 o1 c4';
			const loaded: string[] = [];
			keys.length = 0;
			await session.connect(48000, null, { source: pcmSource, looped: false, adpcmMode: 'through',
				loadPdx: async name => { loaded.push(name); return pdx; } });
			assert.ok(state?.connected, state?.error);
			assert.deepStrictEqual(loaded, ['drums']);
			channelEnergy = [0, 0]; await render();
			assert.strictEqual(channelEnergy[0], 0); assert.ok(channelEnergy[1] > 1, 'Right-panned PCM is audible');
			assert.strictEqual(keys.length, 0, 'PCM-only playback does not invent FM keyboard events');
			session.setMuted(256); await render(); await render();
			channelEnergy = [0, 0]; await render();
			assert.deepStrictEqual(channelEnergy, [0, 0], 'Live ADPCM mute silences both outputs');
			const mutedPosition = progress.position;
			session.setMuted(0); await render(); await render();
			channelEnergy = [0, 0]; await render();
			assert.strictEqual(channelEnergy[0], 0); assert.ok(channelEnergy[1] > 1, 'ADPCM unmute restores the original right pan');
			assert.ok(progress.position > mutedPosition, 'Mute does not pause decoding');
			await session.connect(48000, null, { source: pcmSource, looped: false, muted: 256,
				loadPdx: async () => pdx });
			channelEnergy = [0, 0]; await render();
			assert.deepStrictEqual(channelEnergy, [0, 0], 'Saved ADPCM mute applies before the first sample');
			await session.connect(48000, null, { source: playbackSource.replace('l8 cdef', 'c1'), looped: false, muted: 1 });
			energy = 0; await render();
			assert.strictEqual(energy, 0, 'Saved FM mute applies before key-on');
			session.setMuted(512); energy = 0; await render(); assert.strictEqual(energy, 0, 'Invalid masks are ignored');
			session.setMuted(0); await render(); await render(); energy = 0; await render();
			assert.ok(energy > 1, 'Live FM unmute restores audible output');
			await session.connect(48000, null, { source: pcmSource, looped: false,
				loadPdx: async () => { throw new Error('PDX missing'); } });
			assert.strictEqual(state?.connected, false); assert.match(state?.error ?? '', /PDX missing/);
			await session.connect(48000, null, { source: 'P F2 o1 c4', looped: false, pdxConfigured: true,
				loadPdx: async name => { assert.strictEqual(name, ''); return pdx; } });
			assert.ok(state?.connected, state?.error); await render();
			let releasePdx!: (bytes: Uint8Array) => void;
			let loadingPdx!: () => void;
			const delayed = new Promise<Uint8Array>(resolve => { releasePdx = resolve; });
			const started = new Promise<void>(resolve => { loadingPdx = resolve; });
			const canceled = session.connect(48000, null, { source: pcmSource, looped: false,
				loadPdx: async () => { loadingPdx(); return delayed; } });
			await started; session.disconnect(); await canceled;
			releasePdx(pdx); await new Promise<void>(resolve => setImmediate(resolve));
			assert.strictEqual(state?.connected, false, 'A canceled PDX load cannot restart playback');
		} finally { session.dispose(); changed.dispose(); }
	});

	test('Playback panel follows MML, pauses, resumes, stops and continues through edits', async function () {
		this.timeout(20000);
		const extension = vscode.extensions.all.find(extension => extension.packageJSON.name === 'mmlx-lsp');
		assert.ok(extension);
		const source = '; 日本語 😀\n' + playbackSource;
		const document = await vscode.workspace.openTextDocument({ language: 'mmlx', content: source });
		await vscode.window.showTextDocument(document);
		const initialEditor = vscode.window.activeTextEditor;
		assert.ok(initialEditor?.document === document);
		initialEditor.selection = new vscode.Selection(document.positionAt(source.length - 1), document.positionAt(source.length - 1));
		const context = { extensionUri: extension.extensionUri, subscriptions: [] as vscode.Disposable[] };
		const events = new vscode.EventEmitter<void>();
		const messages = new vscode.EventEmitter<unknown>();
		const changed = new vscode.EventEmitter<void>();
		const wasm = await Wasm.load();
		const playbackLog: string[] = [];
		const playbackOutput = { appendLine: (message: string) => playbackLog.push(message) } as unknown as vscode.OutputChannel;
		const notifications: string[] = [];
		const showErrorMessage = vscode.window.showErrorMessage;
		vscode.window.showErrorMessage = ((message: string) => {
			notifications.push(message);
			return Promise.resolve(undefined);
		}) as typeof showErrorMessage;
		let state: Record<string, unknown> = {};
		let playbackMessageCount = 0;
		let blocks = 0;
		const keyMessages: { id: number; keys: FmKeyEvent[] }[] = [];
		const cursorMessages: Record<string, unknown>[] = [];
		const shortcutMessages: Record<string, unknown>[] = [];
		let browserInit: Record<string, unknown> | undefined;
		let browserAsset: Record<string, unknown> | undefined;
		const provider = new VoiceViewProvider(context as unknown as vscode.ExtensionContext, () => undefined,
			async () => [], async () => [], async () => { throw new Error('MIDI is not used'); }, wasm,
			undefined, undefined, playbackOutput);
		const sources = Reflect.get(provider, 'playbackSources') as PlaybackSourceTracker;
		assert.ok(sources);
		async function highlighted(token: string): Promise<void> {
			for (let count = 0; count < 300 && !sources.ranges.some(range => document.getText(range) === token); count++) {
				await new Promise(resolve => setTimeout(resolve, 5));
			}
			assert.ok(sources.ranges.some(range => document.getText(range) === token), `Expected playback highlight: ${token}`);
		}
		const view = { visible: true, onDidChangeVisibility: events.event, onDidDispose: events.event,
			webview: { cspSource: 'https://test.invalid', asWebviewUri: (uri: vscode.Uri) => uri,
				onDidReceiveMessage: messages.event, options: {}, html: '',
				postMessage: async (message: Record<string, unknown>) => {
					if (message.type === 'playback') { state = message; playbackMessageCount++; }
					if (message.type === 'playbackCursor') { cursorMessages.push(message); }
					if (message.type === 'playbackShortcut') { shortcutMessages.push(message); }
					if (message.type === 'browserPlaybackInit') { browserInit = message; }
					if (message.type === 'browserPlaybackAsset') { browserAsset = message; }
					if (message.type === 'playbackPcm') { assert.ok(message.pcm instanceof ArrayBuffer); blocks++; }
					if (message.type === 'playbackKeys') {
						assert.strictEqual(message.mode, 'emulation'); keyMessages.push(message as unknown as { id: number; keys: FmKeyEvent[] });
					}
					changed.fire(); return true;
				} } } as unknown as vscode.WebviewView;
		function until(predicate: () => boolean): Promise<void> {
			if (predicate()) { return Promise.resolve(); }
			return new Promise((resolve, reject) => {
				const subscription = changed.event(() => { if (predicate()) { clearTimeout(timer); subscription.dispose(); resolve(); } });
				const timer = setTimeout(() => { subscription.dispose(); reject(new Error(`Playback panel timed out: ${JSON.stringify(state)}`)); }, 5000);
			});
		}
		try {
			await provider.resolveWebviewView(view);
			assert.ok(!view.webview.html.includes('id="playback-error"'), 'Playback errors are not rendered in the panel');
			assert.ok(!view.webview.html.includes('data-timeline-status'), 'Timeline analysis status does not shift the layout');
			assert.strictEqual(state.available, true);
			assert.ok(!view.webview.html.includes('OKI ADPCM is not supported yet'));
			messages.fire({ type: 'ready' });
			await new Promise(resolve => setTimeout(resolve, 0));
			assert.strictEqual(cursorMessages.length, 0, 'Opening a new MML does not move its timeline to the editor cursor');
			provider.playbackShortcut('play');
			provider.playbackShortcut('playFromCursor');
			provider.stopPlaybackCommand();
			await until(() => shortcutMessages.length === 3);
			assert.deepStrictEqual(shortcutMessages.map(message => message.action), ['play', 'playFromCursor', 'stop']);
			const cursorEditor = vscode.window.activeTextEditor;
			assert.ok(cursorEditor?.document === document);
			const cursorOffset = source.indexOf('cdef') + 2;
			const expectedSourceOffset = new TextEncoder().encode(source.slice(0, cursorOffset)).length;
			cursorMessages.length = 0;
			const previousPlaybackMessageCount = playbackMessageCount;
			cursorEditor.selection = new vscode.Selection(document.positionAt(cursorOffset), document.positionAt(cursorOffset));
			await until(() => cursorMessages.some(message =>
				message.version === document.version && message.sourceOffset === expectedSourceOffset));
			assert.strictEqual(playbackMessageCount, previousPlaybackMessageCount,
				'Moving the editor cursor does not resend unchanged playback state to the timeline');
			const cursorMessage = cursorMessages.find(message =>
				message.version === document.version && message.sourceOffset === expectedSourceOffset);
			assert.ok(cursorMessage);
			assert.strictEqual(cursorMessage.document, document.uri.toString());
			assert.strictEqual(cursorMessage.sourceOffset, expectedSourceOffset,
				'Editor cursor positions use UTF-8 byte offsets after Unicode text');
			const targetCursorOffset = source.indexOf('cdef');
			messages.fire({ type: 'playbackTimelineNavigate', document: document.uri.toString(), version: document.version,
				sourceOffset: new TextEncoder().encode(source.slice(0, targetCursorOffset)).length });
			await until(() => {
				const activeEditor = vscode.window.activeTextEditor;
				return activeEditor?.document === document
					&& document.offsetAt(activeEditor.selection.active) === targetCursorOffset;
			});
			const navigatedEditor = vscode.window.activeTextEditor;
			assert.ok(navigatedEditor?.document === document);
			assert.strictEqual(document.offsetAt(navigatedEditor.selection.active), targetCursorOffset,
				'Timeline navigation converts UTF-8 source offsets back to the editor cursor');
			messages.fire({ type: 'playbackAction', action: 'play', id: 1, document: document.uri.toString(), sampleRate: 48000 });
			await until(() => state.playing === true);
			assert.ok(view.badge?.tooltip.includes('Playback'));
			messages.fire({ type: 'playbackRender', id: 1, blocks: 4 });
			await until(() => blocks === 4);
			await until(() => keyMessages.some(message => message.id === 1 && message.keys.some(event => event.channel === 0 && event.note === 60)));
			assert.strictEqual(sources.ranges.length, 0, 'Generated PCM must not advance editor highlights');
			messages.fire({ type: 'playbackPosition', id: 999, mode: 'emulation', position: 0 });
			messages.fire({ type: 'playbackPosition', id: 1, mode: 'nanodrive8', position: 0 });
			messages.fire({ type: 'playbackPosition', id: 1, mode: 'emulation', position: 1000 });
			assert.strictEqual(sources.ranges.length, 0, 'Wrong sessions, outputs and future clocks are ignored');
			messages.fire({ type: 'playbackPosition', id: 1, mode: 'emulation', position: 0 });
			await highlighted('c');
			messages.fire({ type: 'playbackAction', action: 'pause', id: 1 });
			assert.strictEqual(state.paused, true); assert.strictEqual(state.playing, false);
			messages.fire({ type: 'playbackPosition', id: 1, mode: 'emulation', position: 0.04 });
			assert.ok(sources.ranges.some(range => document.getText(range) === 'c'), 'Pause keeps the consumed source position');
			messages.fire({ type: 'playbackAction', action: 'resume', id: 1 });
			assert.strictEqual(state.playing, true); assert.strictEqual(state.paused, false);
			messages.fire({ type: 'playbackRender', id: 1, blocks: 4 });
			await until(() => blocks === 8);
			const plain = await vscode.workspace.openTextDocument({ language: 'plaintext', content: 'Not MML' });
			await vscode.window.showTextDocument(plain);
			assert.strictEqual(state.available, true); assert.strictEqual(state.playing, true);
			assert.strictEqual(state.document, document.uri.toString(), 'Switching editors keeps the playback source');
			assert.ok(sources.ranges.some(range => document.getText(range) === 'c'), 'Switching editors keeps source tracking');
			messages.fire({ type: 'playbackRender', id: 1, blocks: 4 });
			await until(() => blocks === 12);
			await vscode.window.showTextDocument(document);
			await until(() => state.available === true);
			messages.fire({ type: 'playbackAction', action: 'play', id: 2, document: document.uri.toString(), sampleRate: 48000 });
			await until(() => state.playing === true);
			messages.fire({ type: 'playbackAction', action: 'stop', id: 2, position: 0.1234 });
			assert.strictEqual(state.playing, false); assert.strictEqual(state.position, 0.1234);
			const editor = await vscode.window.showTextDocument(document);
			const cursor = document.positionAt(document.getText().indexOf('cdef') + 2);
			editor.selection = new vscode.Selection(cursor, cursor);
			messages.fire({ type: 'playbackAction', action: 'playFromCursor', id: 3, document: document.uri.toString(), sampleRate: 48000 });
			await until(() => state.playing === true && state.id === 3);
			assert.ok(Number(state.position) > 0.49 && Number(state.position) < 0.51);
			assert.strictEqual(blocks, 12);
			messages.fire({ type: 'playbackRender', id: 3, blocks: 4 });
			await until(() => blocks === 16);
			await until(() => keyMessages.some(message => message.id === 3 && message.keys.some(event => event.channel === 0 && event.note === 64)));
			messages.fire({ type: 'playbackPosition', id: 3, mode: 'emulation', position: Number(state.position) + 0.001 });
			await highlighted('e');
			messages.fire({ type: 'playbackAction', action: 'stop', id: 3 });
			assert.strictEqual(sources.ranges.length, 0, 'Stop clears cursor playback highlights');
			editor.selection = new vscode.Selection(0, 0, 0, 0);
			messages.fire({ type: 'playbackAction', action: 'playFromCursor', id: 4, document: document.uri.toString(), sampleRate: 48000 });
			await until(() => state.loading === false && state.id === 4 && !!state.error);
			assert.match(String(state.error), /No playable command/);
			assert.ok(notifications.some(message => message.includes('No playable command')));
			assert.ok(playbackLog.some(message => message.includes('No playable command')));
			messages.fire({ type: 'playbackAction', action: 'play', id: 5, document: document.uri.toString(), sampleRate: 48000 });
			messages.fire({ type: 'playbackAction', action: 'stop', id: 5 });
			assert.strictEqual(state.loading, false); assert.strictEqual(state.playing, false);
			messages.fire({ type: 'playbackAction', action: 'stop', id: 5, error: 'Audio output was suspended.' });
			assert.strictEqual(state.error, 'Audio output was suspended.');
			assert.strictEqual(document.getText(), source);
			messages.fire({ type: 'playbackAction', action: 'play', browser: true, id: 6, document: document.uri.toString(), sampleRate: 48000 });
			await until(() => browserInit?.id === 6);
			assert.strictEqual(state.loading, true); assert.strictEqual(state.playing, false);
			assert.match(String(browserInit?.wasm), /wasm32-wasip1\/release\/mmlx-emulator.wasm/);
			Reflect.set(provider, 'browserPdxLoader', async () => Buffer.from([99, 1, 2, 3, 99]).subarray(1, 4));
			messages.fire({ type: 'browserPlaybackAsset', id: 6, name: 'drums' });
			await until(() => browserAsset?.id === 6);
			assert.ok(browserAsset?.bytes instanceof Uint8Array && !Buffer.isBuffer(browserAsset.bytes), 'PDX must cross the Webview boundary as a plain Uint8Array');
			assert.deepStrictEqual(browserAsset.bytes, Uint8Array.of(1, 2, 3), 'PDX excludes Buffer pool padding');
			messages.fire({ type: 'browserPlaybackState', id: 6, ready: true, position: 0, finished: false });
			assert.strictEqual(state.loading, false); assert.strictEqual(state.playing, true);
			const other = await vscode.workspace.openTextDocument({ language: 'mmlx', content: 'A r1' });
			await vscode.window.showTextDocument(other);
			assert.strictEqual(state.playing, true); assert.strictEqual(state.document, document.uri.toString());
			messages.fire({ type: 'playbackRender', id: 6, blocks: 4 });
			assert.strictEqual(blocks, 16, 'Browser playback does not generate PCM in the host');
			messages.fire({ type: 'playbackPosition', id: 6, mode: 'emulation', position: 0 }); await highlighted('c');
			messages.fire({ type: 'playbackAction', action: 'pause', id: 6 }); assert.strictEqual(state.paused, true);
			await vscode.window.showTextDocument(plain);
			assert.strictEqual(state.paused, true); assert.strictEqual(state.document, document.uri.toString());
			messages.fire({ type: 'playbackAction', action: 'resume', id: 6 }); assert.strictEqual(state.playing, true);
			await vscode.window.showTextDocument(document);
			const edit = new vscode.WorkspaceEdit(); edit.insert(document.uri, new vscode.Position(0, 0), ' ');
			await vscode.workspace.applyEdit(edit);
			assert.strictEqual(state.playing, true, 'Editing the visible playback source must not stop audio');
			assert.strictEqual(state.available, true);
			assert.strictEqual(sources.ranges.length, 0, 'Editing clears playback highlights');
			messages.fire({ type: 'browserPlaybackState', id: 6, ready: true, position: 1, finished: false });
			assert.strictEqual(state.playing, true, 'Playback continues after editing the source');
			messages.fire({ type: 'playbackAction', action: 'stop', id: 6 });
			assert.strictEqual(state.playing, false);
			messages.fire({ type: 'browserPlaybackState', id: 6, ready: true, position: 1, finished: false });
			assert.strictEqual(state.playing, false, 'Stopped browser sessions cannot be revived by stale messages');
			const reopened = await vscode.window.showTextDocument(document);
			reopened.selection = new vscode.Selection(cursor, cursor);
			messages.fire({ type: 'playbackAction', action: 'playFromCursor', browser: true, id: 7, document: document.uri.toString(), sampleRate: 48000 });
			await until(() => browserInit?.id === 7);
			assert.strictEqual((browserInit?.options as { cursor: number }).cursor,
				new TextEncoder().encode(document.getText().slice(0, document.offsetAt(cursor))).length);
			messages.fire({ type: 'playbackAction', action: 'stop', id: 7 });
		} finally {
			provider.dispose();
			vscode.window.showErrorMessage = showErrorMessage;
			for (const disposable of context.subscriptions) { disposable.dispose(); }
			events.dispose(); messages.dispose(); changed.dispose();
		}
	});

	test('YM2151 WASI produces polyphonic stereo PCM, releases notes and reconnects', async function () {
		this.timeout(20000);
		const extension = vscode.extensions.all.find(extension => extension.packageJSON.name === 'mmlx-lsp');
		assert.ok(extension);
		const blocks: ArrayBuffer[] = [];
		const changed = new vscode.EventEmitter<void>();
		let state: EmulationState | undefined;
		const session = new EmulationSession(extension.extensionUri, await Wasm.load(), value => { state = value; },
			pcm => { blocks.push(pcm); changed.fire(); });
		const tone = { algorithm: 7, feedback: 0, operatorMask: 15,
			operators: Array.from({ length: 4 }, () => ({ ar: 31, d1r: 0, d2r: 0, rr: 15, d1l: 0, tl: 32, ks: 0, mul: 1, dt1: 0, dt2: 0, ame: 0 })) };
		async function render(): Promise<ArrayBuffer[]> {
			const start = blocks.length;
			const received = new Promise<void>((resolve, reject) => {
				const subscription = changed.event(() => {
					if (blocks.length === start + 4) { clearTimeout(timer); subscription.dispose(); resolve(); }
				});
				const timer = setTimeout(() => { subscription.dispose(); reject(new Error(`Audio timed out: ${state?.error}`)); }, 4000);
			});
			session.request(4);
			await received;
			return blocks.slice(start);
		}
		const energy = (pcm: ArrayBuffer) => new Float32Array(pcm).reduce((total, value) => total + Math.abs(value), 0);
		try {
			await session.connect(48000, tone);
			assert.ok(state?.connected, state?.error ?? 'Emulator did not initialize');
			assert.strictEqual(blocks.length, 0, 'PCM must be demand-driven');
			for (let index = 0; index < 8; index++) { session.note({ type: 'noteOn', source: 0, channel: 0, note: 60 + index, velocity: 127 }); }
			await render();
			const active = await render();
			assert.ok(active.every(pcm => pcm.byteLength === 4096 && energy(pcm) > 1));
			session.note({ type: 'allOff', source: 0 });
			for (let index = 0; index < 16; index++) { await render(); }
			assert.ok((await render()).every(pcm => energy(pcm) < 0.001));
			session.disconnect(); assert.strictEqual(state?.connected, false);
			await session.connect(44100, tone); assert.ok(state?.connected, state?.error);
			session.note({ type: 'noteOn', source: 1, channel: 3, note: 69, velocity: 100 });
			await render(); assert.ok((await render()).some(pcm => energy(pcm) > 1));
		} finally { session.dispose(); changed.dispose(); }
	});

	test('YM2151 WASI cancels pending startup and reports unavailable or invalid audio backends', async function () {
		this.timeout(20000);
		const extension = vscode.extensions.all.find(extension => extension.packageJSON.name === 'mmlx-lsp');
		assert.ok(extension);
		let state: EmulationState | undefined;
		const session = new EmulationSession(extension.extensionUri, await Wasm.load(), value => { state = value; }, () => {});
		try {
			const pending = session.connect(48000); session.disconnect(); await pending;
			assert.strictEqual(state?.connected, false); assert.strictEqual(state?.connecting, false);
			await session.connect(0); assert.strictEqual(state?.connected, false); assert.ok(state?.error);
			await session.connect(48000); assert.ok(state?.connected, state?.error);
			const failed = new Promise<void>((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error('Invalid voice did not stop the backend')), 4000);
				const poll = setInterval(() => { if (state?.error) { clearInterval(poll); clearTimeout(timer); resolve(); } }, 10);
			});
			session.setVoice({ algorithm: 99 }); await failed;
			assert.strictEqual(state?.connected, false); assert.ok(state?.error);
		} finally { session.dispose(); }
		const missing = new EmulationSession(vscode.Uri.joinPath(extension.extensionUri, 'missing-emulator'), await Wasm.load(),
			value => { state = value; }, () => {});
		try { await missing.connect(48000); assert.strictEqual(state?.connected, false); assert.ok(state?.error); }
		finally { missing.dispose(); }
	});
	test('registers the MML language', async () => {
		assert.ok((await vscode.languages.getLanguages()).includes('mmlx'));
	});

	test('smart selection groups only adjacent MML lines from the same channel', async function () {
		this.timeout(30000);
		const extension = vscode.extensions.all.find(extension => extension.packageJSON.name === 'mmlx-lsp');
		assert.ok(extension);
		await extension.activate();
		const voiceData = Array(47).fill('0').join(',');
		const source = `@1 = {\n${voiceData}\n}\nA c4\nB d4\nA e4\n`;
		const document = await vscode.workspace.openTextDocument({ language: 'mmlx', content: source });
		await waitForDiagnostics(document.uri, 0);
		const selections = await vscode.commands.executeCommand<vscode.SelectionRange[]>(
			'vscode.executeSelectionRangeProvider', document.uri, [new vscode.Position(3, 0), new vscode.Position(5, 0)]);
		assert.ok(selections && selections.length === 2);
		const chain = (selection: vscode.SelectionRange): vscode.Range[] => {
			const ranges: vscode.Range[] = [];
			for (let current: vscode.SelectionRange | undefined = selection; current; current = current.parent) {
				ranges.push(current.range);
			}
			return ranges;
		};
		assert.deepStrictEqual(chain(selections[0]), [
			new vscode.Range(3, 0, 3, 1),
			new vscode.Range(3, 0, 3, 4),
			new vscode.Range(0, 0, 6, 0),
		]);
		assert.deepStrictEqual(chain(selections[1]), [
			new vscode.Range(5, 0, 5, 1),
			new vscode.Range(5, 0, 5, 4),
			new vscode.Range(0, 0, 6, 0),
		]);
		const voiceSelection = await vscode.commands.executeCommand<vscode.SelectionRange[]>(
			'vscode.executeSelectionRangeProvider', document.uri, [new vscode.Position(1, 0)]);
		assert.ok(voiceSelection && voiceSelection.length === 1);
		assert.deepStrictEqual(chain(voiceSelection[0]), [
			new vscode.Range(1, 0, 1, 1),
			new vscode.Range(1, 0, 1, voiceData.length),
			new vscode.Range(0, 0, 2, 1),
			new vscode.Range(0, 0, 6, 0),
		]);
	});

	test('toggles MML line comments and block comments based on selection', async () => {
		const extension = vscode.extensions.all.find(extension => extension.packageJSON.name === 'mmlx-lsp');
		assert.ok(extension);
		await extension.activate();
		assert.ok((await vscode.commands.getCommands()).includes('mmlx.toggleComment'));
		const language = extension.packageJSON.contributes.languages.find((language: { id: string }) => language.id === 'mmlx');
		assert.deepStrictEqual(language.configuration, './language-configuration.json');
		const configuration = JSON.parse(await vscode.workspace.fs.readFile(
			vscode.Uri.joinPath(extension.extensionUri, language.configuration)).then(bytes => new TextDecoder().decode(bytes)));
		assert.deepStrictEqual(configuration.comments, { lineComment: ';', blockComment: ['/*', '*/'] });
		const keybinding = extension.packageJSON.contributes.keybindings.find((binding: { command: string }) => binding.command === 'mmlx.toggleComment');
		assert.strictEqual(keybinding.key, 'ctrl+/');
		assert.strictEqual(keybinding.when, 'editorTextFocus && editorLangId == mmlx');

		const document = await vscode.workspace.openTextDocument({ language: 'mmlx', content: 'A t120 c4\nB o4 d4\n' });
		const editor = await vscode.window.showTextDocument(document);
		try {
			editor.selection = new vscode.Selection(0, 0, 0, 0);
			await vscode.commands.executeCommand('mmlx.toggleComment');
			assert.strictEqual(document.lineAt(0).text, '; A t120 c4');
			await vscode.commands.executeCommand('mmlx.toggleComment');
			assert.strictEqual(document.lineAt(0).text, 'A t120 c4');

			editor.selection = new vscode.Selection(0, 2, 0, 6);
			await vscode.commands.executeCommand('mmlx.toggleComment');
			assert.match(document.lineAt(0).text, /^A \/\*.*t120.*\*\/ c4$/);

			editor.selection = new vscode.Selection(0, 0, 1, document.lineAt(1).text.length);
			await vscode.commands.executeCommand('mmlx.toggleComment');
			assert.ok(document.lineAt(0).text.startsWith('; ') && document.lineAt(1).text.startsWith('; '),
				'Multiline selections use line comments on each selected line');
			editor.selection = new vscode.Selection(0, 0, 1, document.lineAt(1).text.length);
			await vscode.commands.executeCommand('mmlx.toggleComment');
			assert.ok(!document.lineAt(0).text.startsWith('; ') && !document.lineAt(1).text.startsWith('; '),
				'Multiline line comments can be toggled off');
		} finally {
			await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
		}
	});

	test('output connections enable NanoDrive8 only with a Settings connection', async () => {
		const extension = vscode.extensions.all.find(extension => extension.packageJSON.name === 'mmlx-lsp');
		assert.ok(extension);
		const { createOutputConnection } = await import(vscode.Uri.joinPath(extension.extensionUri, 'assets', 'webview', 'outputConnection.js').toString());
		const mode = Object.assign(new EventTarget(), { value: 'nanodrive8', disabled: false });
		const attributes = new Map<string, string>();
		const button = Object.assign(new EventTarget(), { disabled: false, title: '',
			setAttribute: (name: string, value: string) => attributes.set(name, value) });
		const requests: { mode: string; connected: boolean }[] = [];
		const controls = createOutputConnection({ querySelector: (selector: string) => selector === 'select' ? mode : selector === '.output-connection' ? button : null },
			(request: { mode: string; connected: boolean }) => requests.push(request));
		assert.strictEqual(button.disabled, true);
		assert.strictEqual(mode.disabled, false);
		button.dispatchEvent(new Event('click')); assert.strictEqual(requests.length, 0);
		controls.setNanoDriveAvailable(true);
		assert.strictEqual(button.disabled, false);
		button.dispatchEvent(new Event('click'));
		assert.deepStrictEqual(requests.pop(), { mode: 'nanodrive8', connected: true });
		controls.setNanoDriveAvailable(false);
		assert.strictEqual(button.disabled, true);
		mode.value = 'emulation'; mode.dispatchEvent(new Event('change'));
		assert.strictEqual(button.disabled, false);
		button.dispatchEvent(new Event('click'));
		assert.deepStrictEqual(requests, [{ mode: 'emulation', connected: true }]);
		controls.setState({ connected: false, connecting: true });
		assert.strictEqual(button.disabled, true); assert.strictEqual(mode.disabled, true);
		controls.setState({ connected: true, connecting: false });
		assert.strictEqual(button.disabled, false); assert.strictEqual(mode.disabled, true);
		assert.strictEqual(attributes.get('aria-pressed'), 'true');
		controls.setState({ connected: false, connecting: false });
		mode.value = 'nanodrive8'; controls.setConnected(false);
		assert.strictEqual(button.disabled, true); assert.strictEqual(mode.disabled, false);
		controls.setState({ connected: false, connecting: false });
		assert.strictEqual(button.disabled, true);
		controls.setNanoDriveAvailable(true); assert.strictEqual(button.disabled, false);
		controls.setState({ connected: true, connecting: false });
		controls.setNanoDriveAvailable(false); assert.strictEqual(button.disabled, false);
		button.dispatchEvent(new Event('click')); assert.deepStrictEqual(requests.pop(), { mode: 'nanodrive8', connected: false });
		controls.setState({ connected: false, connecting: false }); assert.strictEqual(button.disabled, true);
		const template = new TextDecoder().decode(await vscode.workspace.fs.readFile(vscode.Uri.joinPath(extension.extensionUri, 'assets', 'webview', 'voice.html')));
		assert.strictEqual((template.match(/<option value="emulation">Emulation \(ymfm\)<\/option>/g) ?? []).length, 2);
		assert.match(template, /<button\b[^>]*id="playback-play"[^>]*\sdisabled[^>]*>/);
		assert.match(template, /<button\b[^>]*id="playback-stop"[^>]*\sdisabled[^>]*>/);
		const unavailableMode = Object.assign(new EventTarget(), { value: 'emulation', disabled: false });
		const unavailableButton = Object.assign(new EventTarget(), { disabled: true, title: '', setAttribute: () => {} });
		const unavailable = createOutputConnection({ querySelector: (selector: string) => selector === 'select' ? unavailableMode : selector === '.output-connection' ? unavailableButton : null },
			() => assert.fail('Unavailable output must not request a connection'));
		for (const value of ['emulation', 'nanodrive8', 'emulation']) {
			unavailableMode.value = value; unavailableMode.dispatchEvent(new Event('change'));
			unavailable.setConnected(false);
			unavailable.setState({ connected: false, connecting: false });
			assert.strictEqual(unavailableButton.disabled, true);
			assert.strictEqual(unavailableMode.disabled, false);
			unavailableButton.dispatchEvent(new Event('click'));
		}
	});

	test('FM Voice keyboard shows MIDI status and disables keys until output connects', async function () {
		this.timeout(15000);
		const extension = vscode.extensions.all.find(extension => extension.packageJSON.name === 'mmlx-lsp');
		assert.ok(extension);
		const media = vscode.Uri.joinPath(extension.extensionUri, 'assets', 'webview');
		const panel = vscode.window.createWebviewPanel('mmlx.keyboardStateTest', 'mmlx Keyboard State Test', vscode.ViewColumn.Beside,
			{ enableScripts: true, localResourceRoots: [media, vscode.Uri.joinPath(extension.extensionUri, 'assets', 'icon')] });
		let resolveResult!: () => void;
		let rejectResult!: (error: Error) => void;
		const result = new Promise<void>((resolve, reject) => { resolveResult = resolve; rejectResult = reject; });
		const listener = panel.webview.onDidReceiveMessage(message => {
			if (message.type === 'ready') { void panel.webview.postMessage({ type: 'keyboardProbe' }); }
			else if (message.type === 'keyboardResult') { resolveResult(); }
			else if (message.type === 'keyboardFailure') { rejectResult(new Error(message.error)); }
		});
		const nonce = randomUUID();
		const template = new TextDecoder().decode(await vscode.workspace.fs.readFile(vscode.Uri.joinPath(media, 'voice.html')));
		const probe = `<script nonce="${nonce}">
		const nativeAcquire = acquireVsCodeApi; const messages = []; let probeApi;
		window.acquireVsCodeApi = () => {
			const api = nativeAcquire();
			probeApi = api;
			return { ...api, postMessage: message => { messages.push(message); api.postMessage(message); } };
		};
		const send = data => window.dispatchEvent(new MessageEvent('message', { data }));
		const check = (condition, text) => { if (!condition) { throw new Error(text); } };
		window.addEventListener('error', event => probeApi?.postMessage({ type: 'keyboardFailure', error: event.message }));
		window.addEventListener('unhandledrejection', event => probeApi?.postMessage({ type: 'keyboardFailure', error: String(event.reason) }));
		let startProbed = false;
		async function runProbe() {
			try {
				if (!startProbed) {
					if (!document.querySelector('#start-controls img').complete) { requestAnimationFrame(runProbe); return; }
					const startTab = document.getElementById('start-tab');
					check(document.querySelector('[role="tab"]').id === 'start-tab', 'Get Started must be the leftmost tab');
					check([...document.querySelectorAll('[role="tab"]')].map(tab => tab.id).join(',')
						=== 'start-tab,voice-tab,playback-tab,utils-tab,settings-tab',
					'Utilities must appear immediately to the left of Settings');
					check(document.getElementById('utils-tab').textContent === 'Utilities',
					'Utilities tab must use the correctly spelled full label');
					check(document.querySelector('#utils-controls h1').textContent === 'Utilities',
						'Utilities must use its concise section heading');
					check(startTab.getAttribute('aria-selected') === 'true' && !document.getElementById('start-controls').hidden, 'Get Started must be selected initially');
					check(document.querySelector('#start-controls h1').textContent === 'mmlx-lsp', 'Extension title must appear');
					check(document.getElementById('start-tagline').textContent === 'Write MML. Hear it come alive—instantly.',
						'Get Started must show the MML tagline');
					const trustNote = document.getElementById('workspace-trust-note');
					check(trustNote.textContent.includes('trusted workspace') && trustNote.textContent.includes('Restricted Mode')
						&& trustNote.textContent.includes('Manage Workspace Trust'), 'Get Started must explain the workspace trust requirement');
					const trustLink = trustNote.querySelector('a');
					check(trustLink.href === 'https://code.visualstudio.com/docs/editing/workspaces/workspace-trust'
						&& trustLink.target === '_blank', 'Workspace Trust guidance must link to the VS Code documentation');
					check(document.getElementById('pdx-utils-heading').textContent === 'Create PDX'
						&& !!document.getElementById('open-pdx-starter') && !!document.getElementById('build-pdx'),
					'Utils must provide the Create PDX steps and build actions');
					const stepifyButton = document.getElementById('stepify-selection');
					check(document.getElementById('stepify-heading').textContent === 'Stepify MML'
						&& stepifyButton.disabled
						&& document.querySelector('.stepify-example').textContent.includes('ccccdeefff')
						&& document.querySelector('.stepify-example').textContent.includes('c4d16e8f8.'),
					'Utils must explain Stepify MML and show its input/output example');
					send({ type: 'editorSelection', mml: 'ccccdeefff', hasSelection: true });
					check(!stepifyButton.disabled, 'Stepify MML must be available while MML is selected');
					stepifyButton.click();
					check(messages.some(message => message.type === 'stepifySelection'),
						'Stepify MML must request the selection command');
					send({ type: 'editorSelection', mml: '', hasSelection: false });
					check(stepifyButton.disabled, 'Stepify MML must be disabled without a selection');
					const icon = document.querySelector('#start-controls img');
					check(icon.complete && icon.naturalWidth > 0, 'Extension icon must load');
					document.getElementById('open-starter').click();
					check(messages.filter(message => message.type === 'openStarter').length === 1, 'Example button must request a new MML document');
					document.getElementById('build-pdx').click();
					check(messages.filter(message => message.type === 'buildPdx').length === 1, 'Build PDX must request the PDX build command');
					document.getElementById('build-mdx').click();
					check(messages.filter(message => message.type === 'build').length === 1, 'Build MDX must request the configured build command');
					startTab.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
					check(document.getElementById('voice-tab').getAttribute('aria-selected') === 'true' && document.getElementById('start-controls').hidden, 'ArrowRight must switch to FM Voice');
					startProbed = true;
				}
				const key = document.querySelector('#keyboard [data-midi-note="60"]');
				if (!key) { requestAnimationFrame(runProbe); return; }
				const keyboard = document.getElementById('keyboard');
				const badge = document.getElementById('keyboard-midi-status');
				check(keyboard.classList.contains('is-disconnected') && key.getAttribute('aria-disabled') === 'true', 'Keys must start disconnected');
				check(getComputedStyle(keyboard.querySelector('.p-keyboard__body')).opacity < 1, 'Disconnected keyboard must look inactive');
				check(getComputedStyle(badge).display === 'none', 'Disconnected MIDI indicator must not be visible');
				key.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
				check(!messages.some(message => message.type === 'emulationNote'), 'Disconnected keys must not send notes');
				const midi = { type: 'midiSettings', connection: 'FM-1:FM-1 MIDI 1 28:0', ports: ['FM-1:FM-1 MIDI 1 28:0'],
					folder: 'test', editable: false, connected: true, connecting: false, canConnect: true, loading: false, saving: false, error: '' };
				send(midi);
				check(!badge.hidden && badge.textContent === 'MIDI-IN' && badge.title.includes(midi.connection), 'MIDI indicator and port tooltip must appear');
				check(getComputedStyle(badge).display !== 'none', 'Connected MIDI indicator must be visible');
				check(!document.getElementById('midi-settings-status'), 'Settings must not retain the connection message area');
				send({ type: 'outputConnection', target: 'keyboard', id: 0, connected: true, connecting: false });
				check(!keyboard.classList.contains('is-disconnected') && key.getAttribute('aria-disabled') === 'false', 'Output must enable keys');
				check(getComputedStyle(keyboard.querySelector('.p-keyboard__body')).opacity === '1', 'Connected keyboard must restore full contrast');
				key.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
				check(messages.some(message => message.type === 'emulationNote' && message.event === 'noteOn'), 'Connected keys must send notes');
				send({ type: 'outputConnection', target: 'keyboard', id: 0, connected: false, connecting: false });
				check(keyboard.classList.contains('is-disconnected') && key.tabIndex === -1, 'Disconnect must disable keys again');
				check(messages.some(message => message.type === 'emulationNote' && message.event === 'noteOff'), 'Disconnect must release held keys');
				send({ type: 'midiNotes', notes: [64] });
				check(document.querySelector('#keyboard [data-midi-note="64"]').classList.contains('is-active'), 'MIDI feedback must remain independent of output');
				send({ ...midi, connected: false, error: 'MIDI test error' });
				check(badge.hidden, 'Disconnect must hide MIDI badge');
				send({ type: 'outputConnection', target: 'keyboard', id: 0, connected: true, connecting: false });
				const body = keyboard.querySelector('.p-keyboard__body');
				for (const [width, note, label] of [[800, 36, 'C2'], [320, 48, 'C3'], [800, 36, 'C2']]) {
					body.style.width = width + 'px';
					await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
					const keys = [...keyboard.querySelector('.p-keyboard__wrapper').children];
					const lowest = keys[0];
					check(lowest.dataset.midiNote === String(note) && lowest.getAttribute('aria-label') === label, 'Lowest key must be ' + label + ' at width ' + width);
					if (width === 320) { check(keys.length === 37, 'Compact keyboard must have 37 keys'); }
					check(keyboard.querySelector('[data-midi-note="64"]').classList.contains('is-active'), 'Resize must preserve MIDI note feedback');
					lowest.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
					check(messages.at(-1).type === 'emulationNote' && messages.at(-1).event === 'noteOn' && messages.at(-1).note === note, 'Lowest key must send its MIDI note');
					lowest.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter' }));
				}
				const operator = { ar: 22, d1r: 0, d2r: 1, rr: 2, d1l: 1, tl: 47, ks: 2, mul: 12, dt1: 0, dt2: 0, ame: 0 };
				const renderVoice = (operatorMask = 15, values = {}, state = {}, name) => send({ type: 'voice', name, editable: true, editToken: 42, source: 'test.mml',
					voice: { number: 1, algorithm: 2, feedback: 7, operatorMask, operators: Array.from({ length: 4 }, () => ({ ...operator, ...values })) }, ...state });
				renderVoice();
				const voiceLock = document.getElementById('voice-lock');
				check(!voiceLock.disabled && voiceLock.getAttribute('aria-pressed') === 'false'
					&& voiceLock.getAttribute('aria-label') === 'Lock FM voice', 'Voice lock must be available and announced when a voice is selected');
				check(getComputedStyle(voiceLock, '::before').maskImage.includes('unlock.svg'), 'Unlocked voice must show the open-lock icon');
				voiceLock.click();
				check(messages.at(-1).type === 'toggleVoiceLock', 'Voice lock button must request a lock toggle');
				renderVoice(15, {}, { retained: true, locked: true });
				check(voiceLock.getAttribute('aria-pressed') === 'true'
					&& voiceLock.getAttribute('aria-label') === 'Unlock FM voice'
					&& getComputedStyle(voiceLock, '::before').maskImage.includes('lock.svg'),
				'Locked voice must show the retained state and closed-lock icon');
				renderVoice();
				const voiceLabel = document.getElementById('voice-label');
				check(voiceLabel.hidden && voiceLabel.textContent === '', 'Unnamed voices do not show a label');
				send({ type: 'voice', voice: null, invalidNumber: 7, name: 'Grand Piano',
					warning: ['OP1 TL: 128 (0-127)'], editable: false, retained: false });
				const status = document.getElementById('status');
				const warning = document.getElementById('voice-warning');
				check(status.textContent === 'Invalid voice values' && !status.title
					&& !warning.hidden && warning.textContent === 'Out-of-range parameters: OP1 TL: 128 (0-127)',
				'Invalid voice details must appear in the panel instead of a hover tooltip');
				check(document.getElementById('voice-name').textContent === '@7'
					&& !voiceLabel.hidden && voiceLabel.textContent === 'Grand Piano'
					&& !document.getElementById('voice-name').classList.contains('empty')
					&& document.getElementById('summary').hidden && document.getElementById('operators').hidden,
				'Invalid voice values must style the voice identity normally and clear its previous parameters');
				renderVoice(15, {}, {}, 'Grand Piano');
				check(!voiceLabel.hidden && voiceLabel.textContent === 'Grand Piano', 'Adjacent voice comment is shown beside the voice number');
				check(document.getElementById('source').textContent === '(test.mml)', 'Source filename is shown in parentheses');
				renderVoice();
				check(voiceLabel.hidden && voiceLabel.textContent === '', 'Voice labels clear when no name is defined');
				const sections = [...document.querySelectorAll('#operators .operator')];
				const copiedOperator = { ar: 22, d1r: 10, d2r: 8, rr: 6, d1l: 4, tl: 47, ks: 2, mul: 12, dt1: 3, dt2: 1, ame: 1 };
				const emptyOperator = { ar: 0, d1r: 0, d2r: 0, rr: 0, d1l: 0, tl: 0, ks: 0, mul: 0, dt1: 0, dt2: 0, ame: 0 };
				send({ type: 'voice', editable: true, editToken: 42, source: 'test.mml',
					voice: { number: 1, algorithm: 2, feedback: 7, operatorMask: 15,
						operators: [copiedOperator, emptyOperator, emptyOperator, emptyOperator] } });
				const operatorMenu = document.querySelector('.operator-context-menu');
				const openOperatorMenu = index => sections[index]
					.querySelector('svg[aria-label^="OP "][aria-label$=" normalized envelope"]')
					.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
				openOperatorMenu(0);
				check(operatorMenu.hidden === false && [...operatorMenu.querySelectorAll('button')]
					.some(button => button.textContent === 'Copy OP 1 (Modulator) parameters'),
				'Operator copy menu must identify its source as a carrier or modulator');
				[...operatorMenu.querySelectorAll('button')].find(button => button.textContent === 'Copy OP 1 (Modulator) parameters').click();
				openOperatorMenu(1);
				[...operatorMenu.querySelectorAll('button')].find(button => button.textContent === 'Paste to all other operators').click();
				const operatorPaste = messages.at(-1);
				check(operatorPaste.type === 'editVoice' && operatorPaste.token === 42 && operatorPaste.changes.length === 33
					&& operatorPaste.changes.every(change => change.index >= 11)
					&& operatorPaste.changes.every(change => change.value === copiedOperator[
						['ar', 'd1r', 'd2r', 'rr', 'd1l', 'tl', 'ks', 'mul', 'dt1', 'dt2', 'ame'][change.index % 11]]),
				'Paste to all other operators must submit one edit containing all copied parameters');
				send({ type: 'voice', editable: true, editToken: 42, source: 'test.mml',
					voice: { number: 1, algorithm: 2, feedback: 7, operatorMask: 15,
						operators: [copiedOperator, emptyOperator, emptyOperator, emptyOperator] } });
				openOperatorMenu(3);
				[...operatorMenu.querySelectorAll('button')].find(button => button.textContent === 'Paste to OP 2 (Modulator)').click();
				const singleOperatorPaste = messages.at(-1);
				check(singleOperatorPaste.type === 'editVoice' && singleOperatorPaste.token === 42
					&& singleOperatorPaste.changes.length === 11
					&& singleOperatorPaste.changes.every(change => change.index >= 11 && change.index < 22),
				"Paste to an individual operator must submit only that operator's parameters");
				send({ type: 'voice', editable: true, editToken: 42, source: 'test.mml',
					voice: { number: 2, algorithm: 2, feedback: 7, operatorMask: 15,
						operators: [copiedOperator, emptyOperator, emptyOperator, emptyOperator] } });
				openOperatorMenu(1);
				check([...operatorMenu.querySelectorAll('button')].filter(button => button.textContent.startsWith('Paste'))
					.every(button => button.disabled),
				'Changing voices must clear copied operator parameters');
				renderVoice();
				const op1Ar = sections[0].querySelector('input[aria-label="OP 1 AR"]');
				const op1D1r = sections[0].querySelector('input[aria-label="OP 1 D1R"]');
				op1Ar.focus();
				const focusNext = new KeyboardEvent('keydown', { key: 'ArrowRight', altKey: true, bubbles: true, cancelable: true });
				op1Ar.dispatchEvent(focusNext);
				check(focusNext.defaultPrevented && document.activeElement === op1D1r,
					'Alt+ArrowRight must focus the adjacent FM Voice parameter without changing its value');
				const focusPrevious = new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, bubbles: true, cancelable: true });
				op1D1r.dispatchEvent(focusPrevious);
				check(focusPrevious.defaultPrevented && document.activeElement === op1Ar,
					'Alt+ArrowLeft must focus the adjacent FM Voice parameter in the opposite direction');
				const op1D1l = sections[0].querySelector('input[aria-label="OP 1 D1L"]');
				const focusDown = new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true, cancelable: true });
				op1Ar.dispatchEvent(focusDown);
				check(focusDown.defaultPrevented && document.activeElement === op1D1l,
					'Alt+ArrowDown must focus the parameter below the current FM Voice control');
				const focusUp = new KeyboardEvent('keydown', { key: 'ArrowUp', altKey: true, bubbles: true, cancelable: true });
				op1D1l.dispatchEvent(focusUp);
				check(focusUp.defaultPrevented && document.activeElement === op1Ar,
					'Alt+ArrowUp must focus the parameter above the current FM Voice control');
				const algorithmSelect = document.querySelector('#algorithm');
				check(algorithmSelect.closest('label').hidden, 'Redundant algorithm dropdown must be hidden');
				const algorithmDiagram = document.querySelector('[data-algorithm="5"]');
				const algorithmContextMenu = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
				algorithmDiagram.dispatchEvent(algorithmContextMenu);
				check(algorithmContextMenu.defaultPrevented, 'Right-clicking an algorithm diagram must not show a context menu');
				algorithmDiagram.dispatchEvent(new MouseEvent('click', { bubbles: true }));
				check(messages.at(-1).type === 'editVoice' && messages.at(-1).index === 44 && messages.at(-1).value === 5, 'Algorithm diagrams must remain selectable without the dropdown');
				renderVoice();
				const feedback = document.querySelector('#feedback');
				const op1Ks = sections[0].querySelector('select[aria-label="OP 1 KS"]').parentElement.parentElement;
				const feedbackPair = op1Ks.nextElementSibling;
				const ksBounds = op1Ks.getBoundingClientRect();
				const feedbackBounds = feedbackPair.getBoundingClientRect();
				check(feedbackPair.querySelector('dt').textContent === 'FL' && feedbackPair.querySelector('#feedback') === feedback,
					'FL must appear immediately to the right of OP 1 KS');
				check(feedbackBounds.left > ksBounds.left && Math.abs(feedbackBounds.top - ksBounds.top) < 1,
					'FL must share OP 1 KS row in the adjacent column');
				feedback.value = '3';
				feedback.dispatchEvent(new Event('change'));
				check(messages.at(-1).type === 'editVoice' && messages.at(-1).index === 45 && messages.at(-1).value === 3, 'Moved FL control must retain its voice parameter binding');
				renderVoice();
				for (const section of sections) {
					const expectedFields = section === sections[0] ? 'MUL,TL,DT1,DT2,AR,D1R,D1L,D2R,RR,KS,FL,AME'
						: 'MUL,TL,DT1,DT2,AR,D1R,D1L,D2R,RR,KS,AME';
					check([...section.querySelectorAll('dt')].map(term => term.textContent).join(',') === expectedFields, 'Parameter display order must be independent of MML order');
					const releaseWidth = section.querySelector('input[aria-label$=" RR"]').getBoundingClientRect().width;
					const levelWidth = section.querySelector('input[aria-label$=" TL"]').getBoundingClientRect().width;
					check(Math.abs(releaseWidth - levelWidth) < 1, 'RR must have the same width as other numeric fields');
					const multiplier = section.querySelector('select[aria-label$=" MUL"]');
					check(multiplier.options.length === 16 && multiplier.options[0].textContent === '0: x0.5' && multiplier.options[15].textContent === '15: x15', 'MUL must show frequency multipliers including the zero special value');
					const scaling = section.querySelector('select[aria-label$=" KS"]');
					check([...scaling.options].map(option => option.textContent).join(',') === '0: Min,1: Low,2: Med,3: High', 'KS must show key scaling strength');
					check(scaling.title.includes('0: Minimal'), 'KS zero must not be described as disabled');
					const detune = section.querySelector('select[aria-label$=" DT2"]');
					check([...detune.options].map(option => option.textContent).join(',') === '0: 0c,1: 600c,2: 781c,3: 950c', 'DT2 must show coarse detune in cents');
					check(detune.title.includes('100 cents = 1 semitone'), 'DT2 must explain the cents unit');
					const modulation = section.querySelector('input[aria-label$=" AME"]');
					check(modulation.type === 'checkbox' && modulation.getAttribute('role') === 'switch' && modulation.title.includes('AMS'), 'AME must be an amplitude modulation switch with its dependencies');
					const ameToggle = section.querySelector('.operator-ame-toggle');
					const opToggle = section.querySelector('.operator-op-toggle');
					const toggleBar = section.querySelector(':scope > h2 > .operator-toggle-bar');
					check(ameToggle.getAttribute('role') === 'switch' && ameToggle.getAttribute('aria-label').endsWith('AME'), 'AME must be available as an SVG switch on the envelope graph');
					check([ameToggle, opToggle].every(toggle => toggle.tabIndex === -1), 'OP and AME switches must be skipped by Tab navigation');
					opToggle.focus();
					check(getComputedStyle(opToggle).outlineStyle === 'none', 'OP and AME switches must not show a focus outline when clicked');
					check([...section.querySelectorAll('.envelope-handle')].every(handle => handle.tabIndex === -1), 'ADSR handles must be skipped by Tab navigation');
					check(ameToggle.parentElement === toggleBar && opToggle.parentElement === toggleBar
						&& toggleBar.children[0] === ameToggle && toggleBar.children[1] === opToggle, 'AME and OP switches must appear in that order at the upper-right of the operator heading');
					check(Math.abs(toggleBar.getBoundingClientRect().height - section.querySelector('.operator-badge').getBoundingClientRect().height) < 1,
						'Operator toggles must match the adjacent OP badge scale');
					const headingBounds = section.querySelector('h2').getBoundingClientRect();
					const toggleBounds = toggleBar.getBoundingClientRect();
					check(Math.abs((toggleBounds.top + toggleBounds.height / 2) - (headingBounds.top + headingBounds.height / 2)) < 1,
						'Operator toggles must be vertically centered in their heading row');
					check(toggleBounds.right <= headingBounds.right, 'Operator toggles must not overflow the heading row');
				}
				for (const [field, parameter, value] of [['MUL', 7, 0], ['MUL', 7, 15], ['KS', 6, 0], ['KS', 6, 3], ['DT2', 9, 0], ['DT2', 9, 1], ['DT2', 9, 2], ['DT2', 9, 3], ['AME', 10, 0], ['AME', 10, 1]]) {
					renderVoice(15, { ame: field === 'AME' ? 1 - value : 0, dt2: value === 0 ? 1 : 0 });
					const input = sections[1].querySelector('input[aria-label="OP 2 ' + field + '"], select[aria-label="OP 2 ' + field + '"]');
					const ameToggle = sections[1].querySelector('.operator-ame-toggle');
					if (field === 'AME') {
						if (value) { ameToggle.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true })); }
						else { ameToggle.dispatchEvent(new MouseEvent('click', { bubbles: true })); }
					} else {
						if (input.type === 'checkbox') { input.checked = Boolean(value); } else { input.value = String(value); }
						input.dispatchEvent(new Event('change'));
					}
					const edit = messages.at(-1);
					check(edit.type === 'editVoice' && edit.token === 42 && edit.index === 11 + parameter && edit.value === value, 'Meaningful controls must preserve MML parameter indices and values');
					const displayedValue = () => input.type === 'checkbox' ? Number(input.checked) : Number(input.value);
					check(!input.disabled && input.getAttribute('aria-disabled') === 'true' && getComputedStyle(input).opacity === '1', 'Pending controls must lock without disabled styling');
					check(displayedValue() === value, 'Pending edit must preserve its displayed value');
					if (field === 'AME') { check(ameToggle.classList.contains('is-active') === Boolean(value), 'AME background must reflect the toggled value'); }
					check(document.querySelector('#voice-controls').getAttribute('aria-busy') === 'true' && document.querySelector('#status').textContent === '', 'Pending edit must announce busy state without flashing status text');
					renderVoice(15, {}, { editing: true, editable: false, editToken: null });
					check(displayedValue() === value, 'Server busy snapshot must not reset the optimistic value');
					const count = messages.filter(message => message.type === 'editVoice').length;
					if (field === 'AME') { ameToggle.dispatchEvent(new MouseEvent('click', { bubbles: true })); }
					else { input.click(); }
					input.dispatchEvent(new Event('change'));
					check(messages.filter(message => message.type === 'editVoice').length === count && displayedValue() === value, 'Pending edits must block duplicate input');
					if (field === 'MUL' && value === 0) {
						const auditionKey = document.querySelector('#keyboard [data-midi-note="60"]');
						auditionKey.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
						check(messages.at(-1).type === 'emulationNote' && messages.at(-1).event === 'noteOn', 'Voice edits must not block audition keyboard input');
						auditionKey.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true }));
					}
					renderVoice(15, { [field.toLowerCase()]: value });
					check(displayedValue() === value && input.getAttribute('aria-disabled') === 'false' && document.querySelector('#voice-controls').getAttribute('aria-busy') === 'false', 'Confirmed edit must unlock without reverting');
					if (field === 'AME') { check(ameToggle.getAttribute('aria-checked') === String(Boolean(value)), 'AME SVG switch must follow confirmed values'); }
				}
				const maskInputs = [...document.querySelectorAll('#operator-mask input')];
				const opToggles = sections.map(section => section.querySelector('.operator-op-toggle'));
				check(maskInputs.length === 4 && opToggles.every(toggle => toggle?.getAttribute('role') === 'switch'), 'OP must have four SVG switches on the envelope graphs');
				for (let mask = 0; mask <= 15; mask++) {
					for (let index = 0; index < 4; index++) {
						renderVoice(mask);
						check(maskInputs.every((input, bit) => input.checked === Boolean(mask & (1 << bit))), 'OP checkboxes must reflect every mask');
						check(opToggles.every((toggle, bit) => toggle.getAttribute('aria-checked') === String(Boolean(mask & (1 << bit)))), 'OP SVG switches must reflect every mask');
						check(opToggles.every((toggle, bit) => toggle.classList.contains('is-active') === Boolean(mask & (1 << bit))), 'OP backgrounds must reflect every mask');
						check(sections[index].classList.contains('disabled') === !(mask & (1 << index)), 'OP state must match the operator panel');
						check(sections[index].querySelector('.operator-badge').classList.contains('inactive') === !(mask & (1 << index)), 'Disabled operator badges must match algorithm nodes');
						const opacity = (mask & (1 << index)) ? '1' : '0.3';
						const graph = sections[index].querySelector(':scope > svg');
						check(getComputedStyle(graph).opacity === opacity, 'ADSR graph must dim and restore with its OP switch');
						check(getComputedStyle(sections[index].querySelector('.envelope')).opacity === '1', 'Envelope must not be dimmed twice');
						check([...document.querySelectorAll('#algorithms .algorithm-node[data-operator="' + (index + 1) + '"]')].every(node => getComputedStyle(node).opacity === opacity), 'Matching operator nodes must dim and restore in every algorithm');
						check([...sections[index].querySelectorAll('input, select')].every(input => !input.disabled), 'Off operators must remain editable');
						if (mask === 0 && index === 0) { opToggles[index].dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); }
						else { opToggles[index].dispatchEvent(new MouseEvent('click', { bubbles: true })); }
						const edit = messages.at(-1);
						check(edit.type === 'editVoice' && edit.index === 46 && edit.value === (mask ^ (1 << index)), 'OP edits must toggle only the selected bit');
						check(maskInputs[index].checked === Boolean((mask ^ (1 << index)) & (1 << index)), 'OP state must update without flashing back');
						check(opToggles[index].getAttribute('aria-checked') === String(maskInputs[index].checked), 'OP SVG switch state must update immediately');
						check(getComputedStyle(sections[index].querySelector('.operator-op-toggle')).opacity === '1', 'OP switch must not flash dim while an edit is pending');
						check(!sections[index].querySelector('h2').textContent.includes('Off'), 'Disabled OP must not add an OFF label next to the heading');
					}
				}
				renderVoice(9, { ame: 1 });
				for (let algorithm = 0; algorithm < 8; algorithm++) {
					send({ type: 'voice', editable: true, editToken: 42, source: 'test.mml', voice: { number: 1, algorithm, feedback: 7, operatorMask: 9, operators: Array.from({ length: 4 }, () => ({ ...operator, ame: 1 })) } });
					for (let index = 0; index < 4; index++) {
						const carrier = document.querySelector('[data-algorithm="' + algorithm + '"] [data-operator="' + (index + 1) + '"]').classList.contains('carrier');
						check(sections[index].querySelector('.operator-badge').classList.contains('carrier') === carrier, 'Envelope badges must match algorithm carrier roles');
						check(sections[index].querySelector('.operator-role').textContent === (carrier ? 'Carrier' : 'Modulator'), 'Envelope headings must name the operator role');
						check(sections[index].querySelector('h2').getAttribute('aria-label') === 'OP ' + (index + 1) + ' ' + (carrier ? 'Carrier' : 'Modulator') + ((9 & (1 << index)) ? '' : ', Off'), 'Accessible headings must include operator numbers, roles and disabled state');
					}
				}
				check(sections[1].querySelector('input[aria-label="OP 2 AME"]').checked
					&& sections[1].querySelector('.operator-ame-toggle').getAttribute('aria-checked') === 'true'
					&& sections[1].querySelector('.parameter-toggle span').textContent === 'On', 'AME must render the enabled state');
				renderVoice();
				const failedInput = sections[1].querySelector('[aria-label="OP 2 MUL"]');
				failedInput.value = '15'; failedInput.dispatchEvent(new Event('change'));
				renderVoice(15, {}, { editable: false, editing: true, error: true });
				check(failedInput.value === '12' && failedInput.disabled && document.querySelector('#voice-controls').getAttribute('aria-busy') === 'false', 'Failed edits must restore authoritative values and genuine disabled styling');
				renderVoice();
				failedInput.value = '15'; failedInput.dispatchEvent(new Event('change'));
				renderVoice(15, {}, { source: 'other.mml', editable: false, editing: true });
				check(failedInput.value === '12', 'Switching sources must discard pending preview');
				send({ type: 'voice', editable: false, editToken: 42, source: 'test.mml', voice: null });
				check([...document.querySelectorAll('#operators input, #operators select, #operator-mask input')].every(input => input.disabled), 'Missing voice must disable all meaningful controls');
				check([...document.querySelectorAll('.operator-toggle')].every(toggle => toggle.getAttribute('aria-disabled') === 'true' && toggle.tabIndex === -1), 'Missing voice must disable SVG operator switches');
				check([...document.querySelectorAll('.envelope-handle')].every(handle => handle.tabIndex === -1), 'Missing voice must remove ADSR handles from Tab navigation');
				probeApi.postMessage({ type: 'keyboardResult' });
			} catch (error) { probeApi.postMessage({ type: 'keyboardFailure', error: String(error) }); }
		}
		window.addEventListener('message', event => { if (event.data.type === 'keyboardProbe') { runProbe(); } });
		</script>`;
		panel.webview.html = template.replaceAll('{{cspSource}}', panel.webview.cspSource).replaceAll('{{nonce}}', nonce)
			.replaceAll('{{iconUri}}', panel.webview.asWebviewUri(vscode.Uri.joinPath(extension.extensionUri, 'assets', 'icon', 'mmlx.png')).toString())
			.replaceAll('{{styleUri}}', panel.webview.asWebviewUri(vscode.Uri.joinPath(media, 'voice.css')).toString())
			.replaceAll('{{scriptUri}}', panel.webview.asWebviewUri(vscode.Uri.joinPath(media, 'voice.js')).toString())
			.replace('<script type="module"', `${probe}<script type="module"`);
		const timer = setTimeout(() => rejectResult(new Error('Keyboard UI probe timed out')), 8000);
		try { await result; }
		finally { clearTimeout(timer); listener.dispose(); panel.dispose(); }
	});

	test('Get Started opens an editable untitled MML example without a preset save path or modifying existing documents', async function () {
		this.timeout(15000);
		const extension = vscode.extensions.all.find(extension => extension.packageJSON.name === 'mmlx-lsp');
		assert.ok(extension);
		await extension.activate();
		const original = await vscode.workspace.openTextDocument({ language: 'mmlx', content: 'A t120 c4\n' });
		await vscode.window.showTextDocument(original);
		const context = { extensionUri: extension.extensionUri, subscriptions: [] as vscode.Disposable[] };
		const events = new vscode.EventEmitter<void>();
		const messages = new vscode.EventEmitter<unknown>();
		const playbackMessages: Record<string, unknown>[] = [];
		const provider = new VoiceViewProvider(context as unknown as vscode.ExtensionContext, () => undefined, async () => [], async () => []);
		const view = { visible: true, onDidChangeVisibility: events.event, onDidDispose: events.event,
			webview: { cspSource: 'https://test.invalid', asWebviewUri: (uri: vscode.Uri) => uri,
				onDidReceiveMessage: messages.event,
				postMessage: async (message: Record<string, unknown>) => {
					if (message.type === 'playback') { playbackMessages.push(message); }
					return true;
				}, options: {}, html: '' } } as unknown as vscode.WebviewView;
		let subscription: vscode.Disposable | undefined;
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await provider.resolveWebviewView(view);
			const openExample = () => new Promise<vscode.TextDocument>((resolve, reject) => {
				clearTimeout(timer); subscription?.dispose();
				subscription = vscode.window.onDidChangeActiveTextEditor(editor => {
					if (editor?.document.isUntitled && editor.document.languageId === 'mmlx' && editor.document !== original) { resolve(editor.document); }
				});
				timer = setTimeout(() => reject(new Error('Example MML did not open')), 8000);
				messages.fire({ type: 'openStarter' });
			});
			const document = await openExample();
			assert.ok(playbackMessages.some(message => message.document === document.uri.toString() && message.timelineOffset === 1),
				'Opening the Get Started song marks its playback timeline with the one-beat offset');
			const panelHtml = new TextDecoder().decode(await vscode.workspace.fs.readFile(
				vscode.Uri.joinPath(extension.extensionUri, 'assets', 'webview', 'voice.html')));
			assert.match(panelHtml, /<section id="utils-controls"[^>]*>\s*<header><h1>Utilities<\/h1><\/header>\s*<section class="build-settings utility-card mml-utilities"[^>]*>\s*<h2 id="stepify-heading">Stepify MML<\/h2>[\s\S]*<button id="stepify-selection"[^>]*>Stepify MML Selection<\/button>[\s\S]*<h2 id="pdx-utils-heading">Create PDX<\/h2>/);
			assert.match(panelHtml, /<section id="utils-controls"[\s\S]*<section class="build-settings utility-card" aria-labelledby="pdx-utils-heading">[\s\S]*<section class="build-settings utility-card" aria-labelledby="build-settings-heading">[\s\S]*<h2 id="build-settings-heading">Build MDX<\/h2>[\s\S]*<fieldset id="build-settings-fields"[\s\S]*<\/fieldset>\s*<button id="build-mdx"[^>]*>Build MDX<\/button>/);
			assert.doesNotMatch(panelHtml, /<hr\b/);
			assert.doesNotMatch(panelHtml, /id="build-settings-source"/);
			assert.doesNotMatch(panelHtml, /<section id="settings-controls"[\s\S]*id="build-settings-fields"/);
			assert.match(panelHtml, /<pre class="pdx-example"[^>]*>#pcmfile "example\.pdx"\s+; P-W: ADPCM channels\s+; F4: 15 kHz \| @0: Bank 0 \| n0: Voice 0\s+P F4 @0 n0 n0 n0 n0<\/pre>/);
			assert.ok(panelHtml.indexOf('id="open-pdx-starter"') < panelHtml.indexOf('id="build-pdx"'));
			assert.ok(panelHtml.indexOf('id="build-pdx"') < panelHtml.indexOf('class="pdx-example"'));
			assert.strictEqual(document.uri.scheme, 'untitled');
			assert.match(document.uri.path, /^Untitled-\d+$/);
			assert.strictEqual(document.languageId, 'mmlx');
			assert.ok(document.isUntitled && document.isDirty);
			const expected = new TextDecoder().decode(await vscode.workspace.fs.readFile(
				vscode.Uri.joinPath(extension.extensionUri, 'assets', 'mml', 'a-little-prelude.mml')));
			assert.strictEqual(document.getText(), expected);
			assert.strictEqual(original.getText(), 'A t120 c4\n');
			await waitForDiagnostics(document.uri, 0);
			await editSource(document, expected + '\n; My edits\n');
			const second = await openExample();
			assert.match(second.uri.path, /^Untitled-\d+$/);
			assert.notStrictEqual(second.uri.toString(), document.uri.toString());
			assert.strictEqual(second.getText(), expected);
			assert.strictEqual(document.getText(), expected + '\n; My edits\n');
			await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
			await vscode.window.showTextDocument(document);
			await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
		} finally {
			clearTimeout(timer); subscription?.dispose(); provider.dispose();
			for (const disposable of context.subscriptions) { disposable.dispose(); }
			events.dispose(); messages.dispose();
		}
	});

	test('opens the FM voice panel without modifying the selected definition', async function () {
		this.timeout(30000);
		const extension = vscode.extensions.all.find(extension => extension.packageJSON.name === 'mmlx-lsp');
		assert.ok(extension);
		await extension.activate();
		assert.ok((await vscode.commands.getCommands()).includes('mmlx.showVoicePanel'));
		assert.ok((await vscode.commands.getCommands()).includes('mmlx.playSelection'));
		assert.ok((await vscode.commands.getCommands()).includes('mmlx.play'));
		assert.ok((await vscode.commands.getCommands()).includes('mmlx.playFromCursor'));
		assert.ok((await vscode.commands.getCommands()).includes('mmlx.stopPlayback'));
		assert.ok((await vscode.commands.getCommands()).includes('mmlx.toggleVoiceLock'));
		assert.ok((await vscode.commands.getCommands()).includes('mmlx.resetSoundChip'));
		assert.ok(extension.packageJSON.contributes.keybindings.some((binding: { command: string; key: string; mac?: string; when?: string }) =>
			binding.command === 'mmlx.playSelection' && binding.key === 'ctrl+alt+p' && binding.mac === 'cmd+alt+p'
				&& binding.when === 'editorTextFocus && editorLangId == mmlx'));
		assert.ok(!extension.packageJSON.contributes.keybindings.some((binding: { command: string }) =>
			binding.command === 'mmlx.play' || binding.command === 'mmlx.playFromCursor'));
		assert.ok(extension.packageJSON.contributes.keybindings.some((binding: { command: string; key: string; mac?: string; when?: string }) =>
			binding.command === 'mmlx.toggleVoiceLock' && binding.key === 'ctrl+alt+l' && binding.mac === 'cmd+alt+l'
				&& binding.when === 'editorTextFocus && editorLangId == mmlx'));
		assert.ok(extension.packageJSON.contributes.keybindings.some((binding: { command: string; key: string; mac?: string; when?: string }) =>
			binding.command === 'mmlx.resetSoundChip' && binding.key === 'ctrl+alt+r' && binding.mac === 'cmd+alt+r'
				&& binding.when === 'editorTextFocus && editorLangId == mmlx'));
		assert.ok(extension.packageJSON.contributes.views.mmlx.some((view: { id: string; type: string }) =>
			view.id === 'mmlx.voice' && view.type === 'webview'));
		assert.strictEqual(extension.packageJSON.contributes.viewsContainers.panel[0].title, 'mmlx');
		assert.strictEqual(extension.packageJSON.contributes.views.mmlx[0].name, 'mmlx');
		const source = '@7 = {\n' + '31,12,4,8,6,20,1,2,3,1,0,\n'.repeat(4) + '5,3,15\n}\nA @7 c4\n';
		const document = await vscode.workspace.openTextDocument({ language: 'mmlx', content: source });
		const editor = await vscode.window.showTextDocument(document);
		const position = new vscode.Position(2, 4);
		editor.selection = new vscode.Selection(position, position);
		await waitForDiagnostics(document.uri, 0);
		const version = document.version;
		try {
			await vscode.commands.executeCommand('mmlx.showVoicePanel');
			assert.strictEqual(document.getText(), source);
			assert.strictEqual(document.version, version);
			assert.ok(editor.selection.active.isEqual(position));
		} finally {
			await vscode.commands.executeCommand('workbench.action.closePanel');
		}
	});

	test('FM voice algorithm table matches YM2151 connections and carriers', async () => {
		const extension = vscode.extensions.all.find(extension => extension.packageJSON.name === 'mmlx-lsp');
		assert.ok(extension);
		const module = await import(vscode.Uri.joinPath(extension.extensionUri, 'assets', 'webview', 'voiceControls.js').toString());
		assert.deepStrictEqual(module.algorithmConnections.map((connection: { edges: number[][] }) => connection.edges), [
			[[0, 1], [1, 2], [2, 3]], [[0, 2], [1, 2], [2, 3]],
			[[0, 3], [1, 2], [2, 3]], [[0, 1], [1, 3], [2, 3]],
			[[0, 1], [2, 3]], [[0, 1], [0, 2], [0, 3]], [[0, 1]], []
		]);
		assert.deepStrictEqual(module.algorithmConnections.map((connection: { carriers: number[] }) => connection.carriers),
			[[3], [3], [3], [3], [1, 3], [1, 2, 3], [1, 2, 3], [0, 1, 2, 3]]);
	});

	test('FM voice attack follows YMFM attenuation while preserving normalized handles', async () => {
		const extension = vscode.extensions.all.find(extension => extension.packageJSON.name === 'mmlx-lsp');
		assert.ok(extension);
		const module = await import(vscode.Uri.joinPath(extension.extensionUri, 'assets', 'webview', 'voiceControls.js').toString());
		const original = { ar: 16, tl: 0, rr: 8, d1r: 12, d1l: 3, d2r: 8 };
		const points: number[][] = module.envelopeAttackPoints(original);
		assert.deepStrictEqual(points[0], [12, 116]);
		assert.deepStrictEqual(points.at(-1), module.envelopeHandlePositions(original).attack);
		const expectedAttenuations = [1023, 959, 899, 842];
		for (const [index, attenuation] of expectedAttenuations.entries()) {
			assert.ok(Math.abs((points[index][1] - 16) / 100 * 1023 - attenuation) < 0.000001);
		}
		for (const ar of [0, 1, 16, 30, 31]) {
			for (const tl of [0, 40, 127]) {
				const operator = { ...original, ar, tl };
				const attack: number[][] = module.envelopeAttackPoints(operator);
				assert.deepStrictEqual(attack.at(-1), module.envelopeHandlePositions(operator).attack);
				assert.ok(attack.every(([positionX, positionY]) => Number.isFinite(positionX) && Number.isFinite(positionY) && positionY >= 16 && positionY <= 116));
				assert.ok(attack.every((point, index) => index === 0 || (point[0] >= attack[index - 1][0] && point[1] <= attack[index - 1][1])));
				if (ar === 0) { assert.ok(attack.every(point => point[1] === 116)); }
				if (ar === 31) { assert.deepStrictEqual(attack[1], [12, module.envelopeHandlePositions(operator).attack[1]]); }
			}
		}
	});

	test('FM voice envelope dragging maps and clamps all envelope parameters', async () => {
		const extension = vscode.extensions.all.find(extension => extension.packageJSON.name === 'mmlx-lsp');
		assert.ok(extension);
		const module = await import(vscode.Uri.joinPath(extension.extensionUri, 'assets', 'webview', 'voiceControls.js').toString());
		const original = { ar: 16, tl: 10, rr: 8, d1r: 12, d1l: 3, d2r: 8 };
		const base = module.envelopeHandlePositions(original);
		for (let ar = 0; ar <= 31; ar++) {
			const point = module.envelopeHandlePositions({ ...original, ar }).attack;
			assert.strictEqual(module.dragEnvelope(original, 'attack', point[0] - base.attack[0], 0).ar, ar);
		}
		for (let tl = 0; tl <= 127; tl++) {
			assert.strictEqual(module.dragEnvelope(original, 'attack', 0, (tl - original.tl) * 0.75 / 96 * 100).tl, tl);
		}
		for (let rr = 0; rr <= 15; rr++) {
			const point = module.envelopeHandlePositions({ ...original, rr }).release;
			assert.strictEqual(module.dragEnvelope(original, 'release', point[0] - base.release[0], 0).rr, rr);
		}
		for (let d1r = 0; d1r <= 31; d1r++) {
			const point = module.envelopeHandlePositions({ ...original, d1r }).decay;
			assert.strictEqual(module.dragEnvelope(original, 'decay', point[0] - base.decay[0], 0).d1r, d1r);
		}
		for (let d1l = 0; d1l <= 15; d1l++) {
			const level = d1l === 15 ? 93 : d1l * 3;
			assert.strictEqual(module.dragEnvelope(original, 'decay', 0, (level - original.d1l * 3) / 96 * 100).d1l, d1l);
		}
		for (let d2r = 0; d2r <= 31; d2r++) {
			const point = module.envelopeHandlePositions({ ...original, d2r }).keyoff;
			assert.strictEqual(module.dragEnvelope(original, 'keyoff', 0, point[1] - base.keyoff[1]).d2r, d2r);
		}
		for (const kind of ['attack', 'decay', 'keyoff', 'release']) {
			assert.deepStrictEqual(module.dragEnvelope(original, kind, 0, 0), original);
		}
		assert.deepStrictEqual(module.dragEnvelope({ ...original, d1r: 0 }, 'keyoff', 0, 10), { ...original, d1r: 0 });
		assert.strictEqual(module.dragEnvelope(original, 'decay', -1000000, -1000000).d1l, 0);
		assert.strictEqual(module.dragEnvelope(original, 'decay', -1000000, 1000000).d1l, 15);
		assert.strictEqual(module.dragEnvelope(original, 'keyoff', 0, -1000000).d2r, 0);
		assert.strictEqual(module.dragEnvelope(original, 'keyoff', 0, 1000000).d2r, 31);
		assert.deepStrictEqual(module.dragEnvelope({ ...original, ar: 0 }, 'attack', 0, 0), { ...original, ar: 0 });
		assert.deepStrictEqual(module.dragEnvelope(original, 'attack', -1000000, -1000000), { ...original, ar: 31, tl: 0 });
		assert.deepStrictEqual(module.dragEnvelope(original, 'attack', 1000000, 1000000), { ...original, ar: 0, tl: 127 });
	});

	test('FM voice algorithm connections use only orthogonal paths', async () => {
		const extension = vscode.extensions.all.find(extension => extension.packageJSON.name === 'mmlx-lsp');
		assert.ok(extension);
		const module = await import(vscode.Uri.joinPath(extension.extensionUri, 'assets', 'webview', 'voiceControls.js').toString());
		assert.strictEqual(module.connectionPath([24, 52], [64, 52]), 'M 36 52 H 52');
		assert.strictEqual(module.connectionPath([24, 28], [84, 52]), 'M 36 28 H 54 V 52 H 72');
		assert.strictEqual(module.connectionPath([104, 76], [180, 52], 6), 'M 116 76 H 145 V 52 H 174');
		const con2 = module.algorithmConnections[2];
		assert.strictEqual(module.connectionPath(con2.positions[0], con2.positions[3], 12, con2.bendX),
			'M 36 28 H 114 V 52 H 132');
		assert.strictEqual(module.connectionPath(con2.positions[2], con2.positions[3], 12, con2.bendX),
			'M 96 76 H 114 V 52 H 132');
		for (const connection of module.algorithmConnections) {
			const paths = connection.edges.map(([start, end]: number[]) =>
				module.connectionPath(connection.positions[start], connection.positions[end], 12, connection.bendX));
			paths.push(...connection.carriers.map((operator: number) =>
				module.connectionPath(connection.positions[operator], [180, 52], 6)));
			for (const path of paths) {
				assert.deepStrictEqual([...path.matchAll(/[A-Za-z]/g)].map(match => match[0]),
					path.includes(' V ') ? ['M', 'H', 'V', 'H'] : ['M', 'H']);
				assert.ok(!/NaN|Infinity/.test(path));
			}
		}
	});

	test('FM voice requests convert workspace file URIs before sending', async function () {
		this.timeout(10000);
		const extension = vscode.extensions.all.find(extension => extension.packageJSON.name === 'mmlx-lsp');
		assert.ok(extension);
		const folder = vscode.workspace.workspaceFolders?.[0];
		assert.ok(folder);
		const document = await vscode.workspace.openTextDocument(vscode.Uri.joinPath(folder.uri, 'example.mml'));
		const editor = await vscode.window.showTextDocument(document);
		editor.selection = new vscode.Selection(4, 6, 4, 6);
		const context = { extensionUri: extension.extensionUri, subscriptions: [] as vscode.Disposable[] };
		const events = new vscode.EventEmitter<void>();
		const messages = new vscode.EventEmitter<unknown>();
		let deliver: (value: { voice: { number: number } }) => void = () => undefined;
		let rejectUpdate: (error: Error) => void = () => undefined;
		const updated = new Promise<{ voice: { number: number } }>(resolve => { deliver = resolve; });
		const updateFailed = new Promise<never>((_resolve, reject) => { rejectUpdate = reject; });
		let request: { method: string; params: { textDocument: { uri: string }; position: vscode.Position } } | undefined;
		const client = {
			isRunning: () => true,
			code2ProtocolConverter: {
				asTextDocumentPositionParams: (document: vscode.TextDocument, position: vscode.Position) => ({
					textDocument: { uri: createUriConverters()!.code2Protocol(document.uri) },
					position: { line: position.line, character: position.character }
				})
			},
			sendRequest: async (method: string, params: { textDocument: { uri: string }; position: vscode.Position }) => {
				request = { method, params };
				return { number: 1 };
			}
		} as unknown as LanguageClient;
		const provider = new VoiceViewProvider(context as unknown as vscode.ExtensionContext, () => client);
		const view = {
			visible: true,
			onDidChangeVisibility: events.event,
			onDidDispose: events.event,
			webview: {
				cspSource: 'https://test.invalid',
				asWebviewUri: (uri: vscode.Uri) => uri,
				onDidReceiveMessage: messages.event,
				postMessage: (message: { voice: { number: number } | null; error?: boolean }) => {
					if (message.error) { rejectUpdate(new Error('Voice request failed.')); }
					if (message.voice) { deliver({ voice: message.voice }); }
					return Promise.resolve(true);
				}
			}
		} as unknown as vscode.WebviewView;
		try {
			await provider.resolveWebviewView(view);
			assert.strictEqual((await Promise.race([updated, updateFailed])).voice.number, 1);
			assert.strictEqual(request?.method, 'mmlx/voiceAtPosition');
			assert.strictEqual(request?.params.textDocument.uri, 'file:///workspace/example.mml');
			assert.deepStrictEqual(request?.params.position, { line: 4, character: 6 });
		} finally {
			provider.dispose();
			for (const subscription of context.subscriptions) { subscription.dispose(); }
			events.dispose();
			messages.dispose();
		}
	});

	test('Node serial port enumeration works in the extension host', async function () {
		this.timeout(15000);
		const { autoDetect } = await import('@serialport/bindings-cpp');
		const ports = await autoDetect().list();
		assert.ok(Array.isArray(ports));
		assert.ok(ports.every(port => typeof port.path === 'string' && port.path.length > 0));
	});

	test('Node MIDI input port enumeration works in the extension host', async function () {
		this.timeout(15000);
		const ports = await listMidiInputPorts();
		assert.ok(Array.isArray(ports));
		assert.ok(ports.every(port => typeof port === 'string' && port.length > 0));
	});

	test('native MIDI input receives note on and off from a virtual port in the extension host', async function () {
		this.timeout(15000);
		if (process.platform === 'win32') { this.skip(); }
		const { Output } = await import('@julusian/midi');
		const output = new Output();
		const updates = new vscode.EventEmitter<number[]>();
		const connection = new MidiInputConnection(() => {}, undefined, notes => updates.fire(notes));
		const name = `mmlx-test-${randomUUID()}`;
		async function send(message: number[], expected: number[]): Promise<void> {
			const received = new Promise<void>((resolve, reject) => {
				const subscription = updates.event(notes => {
					if (notes.length === expected.length && notes.every((note, index) => note === expected[index])) {
						clearTimeout(timeout); subscription.dispose(); resolve();
					}
				});
				const timeout = setTimeout(() => { subscription.dispose(); reject(new Error('Native MIDI receive timed out')); }, 3000);
			});
			output.sendMessage(message);
			await received;
		}
		try {
			try { output.openVirtualPort(name); } catch { this.skip(); }
			const port = (await listMidiInputPorts()).find(port => port.includes(name));
			assert.ok(port, 'Virtual MIDI source was not enumerated');
			await connection.connect(port);
			assert.strictEqual(connection.state.connected, true, connection.state.error);
			await send([0x90, 60, 100], [60]);
			await send([0x90, 64, 100], [60, 64]);
			await send([0x80, 60, 0], [64]);
			await send([0x90, 64, 0], []);
		} finally {
			connection.disconnect(); output.destroy(); updates.dispose();
		}
	});

	test('MIDI-IN settings list ports, save folder configuration and handle refresh failures', async function () {
		this.timeout(20000);
		const extension = vscode.extensions.all.find(extension => extension.packageJSON.name === 'mmlx-lsp');
		assert.ok(extension);
		const folder = vscode.workspace.workspaceFolders![0];
		const configuration = vscode.workspace.getConfiguration('mmlx', folder.uri);
		const setting = configuration.inspect<string>('midi.input');
		const previous = vscode.workspace.workspaceFile ? setting?.workspaceFolderValue : setting?.workspaceValue;
		const context = { extensionUri: extension.extensionUri, subscriptions: [] as vscode.Disposable[] };
		const events = new vscode.EventEmitter<void>();
		const messages = new vscode.EventEmitter<unknown>();
		type MidiMessage = { type: string; folder: string; connection: string; editable: boolean;
			loading: boolean; error: string; ports: string[]; connected: boolean; canConnect: boolean; notes?: number[] };
		const updates = new vscode.EventEmitter<MidiMessage>();
		let latest: MidiMessage | undefined;
		let ports = ['Keyboard 10', 'Keyboard 2', 'Keyboard 2', ''];
		let failure = false;
		let openFailure = false;
		let destroyed = 0;
		const notifications: string[] = [];
		const showErrorMessage = vscode.window.showErrorMessage;
		vscode.window.showErrorMessage = ((message: string) => {
			notifications.push(message);
			return Promise.resolve(undefined);
		}) as typeof showErrorMessage;
		const inputs: NodeEventEmitter[] = [];
		let notes: number[] = [];
		const noteEvents: unknown[] = [];
		function waitFor(predicate: (message: MidiMessage) => boolean): Promise<MidiMessage> {
			if (latest && predicate(latest)) { return Promise.resolve(latest); }
			return new Promise((resolve, reject) => {
				const subscription = updates.event(message => {
					if (predicate(message)) { clearTimeout(timeout); subscription.dispose(); resolve(message); }
				});
				const timeout = setTimeout(() => { subscription.dispose(); reject(new Error('MIDI update timed out')); }, 4000);
			});
		}
		const provider = new VoiceViewProvider(context as unknown as vscode.ExtensionContext, () => undefined, async () => [], async () => {
			if (failure) { throw new Error('MIDI enumeration failed'); }
			return ports;
		}, async () => {
			const input = Object.assign(new NodeEventEmitter(), {
				getPortCount: () => ports.length, getPortName: (index: number) => ports[index],
				ignoreTypes: () => {}, openPort: () => { if (openFailure) { throw new Error('MIDI open failed'); } },
				destroy: () => { destroyed++; input.removeAllListeners(); }
			});
			inputs.push(input);
			return input;
		});
		const view = { visible: true, onDidChangeVisibility: events.event, onDidDispose: events.event,
			webview: { cspSource: 'https://test.invalid', asWebviewUri: (uri: vscode.Uri) => uri,
				onDidReceiveMessage: messages.event, postMessage: (message: MidiMessage) => {
					if (message.type === 'midiSettings') { latest = message; updates.fire(message); }
					if (message.type === 'midiNotes') { notes = message.notes ?? []; }
					if (message.type === 'midiNote') { noteEvents.push((message as unknown as { event: unknown }).event); }
					return Promise.resolve(true);
				} }
		} as unknown as vscode.WebviewView;
		try {
			await provider.resolveWebviewView(view);
			messages.fire({ type: 'ready' });
			assert.strictEqual(view.title, 'mmlx');
			assert.strictEqual(view.badge, undefined);
			const listed = await waitFor(message => !message.loading && message.ports.length === 2);
			assert.deepStrictEqual(listed.ports, ['Keyboard 2', 'Keyboard 10']);
			messages.fire({ type: 'updateMidiInput', folder: folder.uri.toString(), value: 'Keyboard 2' });
			await waitFor(message => message.editable && message.connection === 'Keyboard 2');
			assert.strictEqual(vscode.workspace.getConfiguration('mmlx', folder.uri).get('midi.input'), 'Keyboard 2');
			const text = new TextDecoder().decode(await vscode.workspace.fs.readFile(vscode.Uri.joinPath(folder.uri, '.vscode', 'settings.json')));
			assert.ok(text.includes('"mmlx.midi.input"'));
			for (const value of ['Unknown keyboard', 42]) {
				messages.fire({ type: 'updateMidiInput', folder: folder.uri.toString(), value });
				assert.strictEqual(latest?.error, 'Invalid MIDI input port.');
			}
			messages.fire({ type: 'updateMidiInput', folder: 'file:///wrong-folder', value: '' });
			assert.strictEqual(vscode.workspace.getConfiguration('mmlx', folder.uri).get('midi.input'), 'Keyboard 2');
			messages.fire({ type: 'setMidiInputConnection', folder: 'file:///wrong-folder', connected: true });
			assert.strictEqual(inputs.length, 0);
			openFailure = true;
			messages.fire({ type: 'setMidiInputConnection', folder: folder.uri.toString(), connected: true });
			await waitFor(message => message.error === 'MIDI open failed');
			assert.ok(notifications.includes('MIDI input: MIDI open failed'));
			assert.strictEqual(destroyed, 1);
			assert.strictEqual(view.badge, undefined);
			openFailure = false;
			messages.fire({ type: 'setMidiInputConnection', folder: folder.uri.toString(), connected: true });
			const connected = await waitFor(message => message.connected);
			assert.strictEqual(connected.editable, false);
			assert.strictEqual(view.title, 'mmlx [Connected]');
			assert.deepStrictEqual(view.badge, { value: 1, tooltip: 'Connected: MIDI-IN' });
			inputs.at(-1)!.emit('noteon', 60, 100, { channel: 0 });
			assert.deepStrictEqual(notes, [60]);
			assert.deepStrictEqual(noteEvents.at(-1), { type: 'noteOn', channel: 0, note: 60, velocity: 100 });
			inputs.at(-1)!.emit('noteoff', 60, 0, { channel: 0 });
			assert.deepStrictEqual(notes, []);
			assert.deepStrictEqual(noteEvents.at(-1), { type: 'noteOff', channel: 0, note: 60 });
			messages.fire({ type: 'updateMidiInput', folder: folder.uri.toString(), value: 'Keyboard 10' });
			assert.strictEqual(vscode.workspace.getConfiguration('mmlx', folder.uri).get('midi.input'), 'Keyboard 2');
			messages.fire({ type: 'setMidiInputConnection', folder: folder.uri.toString(), connected: false });
			await waitFor(message => !message.connected && message.editable);
			assert.strictEqual(destroyed, 2);
			assert.strictEqual(view.title, 'mmlx');
			assert.strictEqual(view.badge, undefined);
			ports = [];
			messages.fire({ type: 'getMidiInputPorts' });
			const removed = await waitFor(message => !message.loading && message.ports.length === 0);
			assert.strictEqual(removed.connection, 'Keyboard 2');
			failure = true;
			messages.fire({ type: 'getMidiInputPorts' });
			await waitFor(message => !message.loading && message.error === 'MIDI enumeration failed');
			assert.ok(notifications.includes('MIDI input: MIDI enumeration failed'));
			failure = false;
			ports = ['Keyboard 2'];
			messages.fire({ type: 'getMidiInputPorts' });
			await waitFor(message => !message.loading && !message.error && message.ports.length === 1);
			messages.fire({ type: 'setMidiInputConnection', folder: folder.uri.toString(), connected: true });
			await waitFor(message => message.connected);
			inputs.at(-1)!.emit('noteon', 60, 100, { channel: 0 });
			ports = [];
			messages.fire({ type: 'getMidiInputPorts' });
			await waitFor(message => !message.loading && !message.connected);
			assert.deepStrictEqual(notes, []);
			assert.strictEqual(destroyed, 3);
			messages.fire({ type: 'updateMidiInput', folder: folder.uri.toString(), value: '' });
			await waitFor(message => message.editable && message.connection === '');
			await configuration.update('midi.input', 'External keyboard', vscode.ConfigurationTarget.WorkspaceFolder);
			await waitFor(message => message.connection === 'External keyboard');
			ports = ['Keyboard 2'];
			await configuration.update('midi.input', 'Keyboard 2', vscode.ConfigurationTarget.WorkspaceFolder);
			messages.fire({ type: 'getMidiInputPorts' });
			await waitFor(message => !message.loading && message.canConnect);
			messages.fire({ type: 'setMidiInputConnection', folder: folder.uri.toString(), connected: true });
			await waitFor(message => message.connected);
			inputs.at(-1)!.emit('noteon', 60, 100, { channel: 0 });
			await configuration.update('midi.input', 'External keyboard', vscode.ConfigurationTarget.WorkspaceFolder);
			await waitFor(message => message.connection === 'External keyboard' && !message.connected);
			assert.deepStrictEqual(notes, []);
			assert.strictEqual(destroyed, 4);
			await configuration.update('midi.input', 'Keyboard 2', vscode.ConfigurationTarget.WorkspaceFolder);
			await waitFor(message => message.canConnect);
			messages.fire({ type: 'setMidiInputConnection', folder: folder.uri.toString(), connected: true });
			await waitFor(message => message.connected);
			for (const property of ['title', 'badge']) {
				Object.defineProperty(view, property, { set: () => { throw new Error('Disposed view marker must not be updated'); } });
			}
			events.fire();
			assert.strictEqual(destroyed, 5);
			assert.strictEqual(inputs.at(-1)!.listenerCount('noteon'), 0);
		} finally {
			provider.dispose();
			for (const subscription of context.subscriptions) { subscription.dispose(); }
			vscode.window.showErrorMessage = showErrorMessage;
			await configuration.update('midi.input', previous, vscode.ConfigurationTarget.WorkspaceFolder);
			events.dispose(); messages.dispose(); updates.dispose();
		}
	});

	test('NanoDrive8 independent runtime encodes real WASM, streams playback and releases failed ports', async function () {
		this.timeout(20000);
		const extension = vscode.extensions.all.find(extension => extension.packageJSON.name === 'mmlx-lsp'); assert.ok(extension);
		const entry = vscode.Uri.joinPath(extension.extensionUri, 'dist', 'nanodriveThread.js').fsPath;
		const wasmPath = vscode.Uri.joinPath(extension.extensionUri, 'server', 'target', 'wasm32-wasip1-threads', 'release', 'mmlx-nanodrive.wasm').fsPath;
		const runtime = new NanoDriveRuntime(entry, wasmPath);
		try {
			const ping = await runtime.request({ operation: 'encode', command: 'ping', requestId: 1, payload: [0x4e, 0x44, 0x38] });
			assert.ok(ping && 'bytes' in ping);
			assert.deepStrictEqual(ping.bytes, Uint8Array.from([0, 7, 0x4e, 0x44, 1, 1, 1, 1, 2, 3, 6, 0x4e, 0x44, 0x38, 0x44, 0xb9, 0]));
			assert.deepStrictEqual(await runtime.request({ operation: 'decode', body: [7, 0x4e, 0x44, 1, 2, 1, 1, 2, 4, 1, 6, 0x4e, 0x44, 0x38, 0x14, 0xfa], request: Array.from(ping.bytes) }), { status: 0 });
			for (const audio of [false, true]) {
				const source = new TextEncoder().encode(playbackSource + (audio ? 'P o1 c4' : ''));
				await runtime.request({ operation: 'upload', asset: 'source', offset: 0, bytes: Array.from(source) });
				assert.deepStrictEqual(await runtime.request({ operation: 'playbackInit', looped: false }), { audio });
				let ended = false; let position = 0;
				for (let index = 0; index < 1000 && !ended; index++) {
					const chunk = await runtime.request({ operation: 'playbackNext', requestId: index * 128 });
					assert.ok(chunk && 'bytes' in chunk && chunk.bytes instanceof Uint8Array);
					if (audio && chunk.bytes.length) {
						const prepared = await runtime.request({ operation: 'playbackPrepare', bytes: Array.from(chunk.bytes), position: chunk.position! });
						assert.ok(prepared && 'bytes' in prepared && prepared.bytes instanceof Uint8Array);
					}
					assert.ok(chunk.position! >= position); position = chunk.position!; ended = chunk.ended!;
				}
				assert.ok(ended && position > 0); await runtime.request({ operation: 'playbackStop' });
			}
			const timings = runtime.diagnostics.operations;
			assert.ok(timings.playbackNext.count > 0 && timings.playbackNext.maxExecutionMs > 0);
			assert.ok(timings.playbackNext.maxQueueMs >= 0 && timings.playbackNext.maxRoundTripMs > 0);
			assert.ok(timings.playbackPrepare.count > 0 && timings.playbackPrepare.maxExecutionMs > 0);
			await assert.rejects(runtime.request({ operation: 'encode', command: 'setOutputVolume', requestId: 42, payload: [97] }));
		} finally { await runtime.dispose(); }
		await assert.rejects(runtime.request({ operation: 'playbackInfo' }), /stopped/);
		const diagnostics: string[] = [];
		const client = new NanoDriveThreadClient(entry, wasmPath, () => {}, () => {}, () => {}, message => diagnostics.push(message), () => {}, () => {});
		try {
			await client.connect(path.join(tmpdir(), `missing-nanodrive-${randomUUID()}`));
			assert.strictEqual(client.state.connected, false); assert.ok(client.state.error);
			await client.disconnect();
		} finally { await client.dispose(); }
		const failed = new NanoDriveThreadClient(entry, wasmPath, () => {}, () => {}, () => {}, () => {}, () => {}, () => {});
		try {
			const pending = failed.setMuted(0);
			const rejected = assert.rejects(pending, /service (exited|disconnected)/);
			const child = Reflect.get(failed, 'worker') as import('node:child_process').ChildProcess;
			child.kill(); await rejected;
			assert.strictEqual(failed.state.connected, false); assert.strictEqual(failed.playbackState.busy, false);
			await failed.connect(path.join(tmpdir(), `missing-nanodrive-${randomUUID()}`));
			assert.ok(failed.state.error, 'A failed child service can be restarted');
		} finally { await failed.dispose(); }
	});

	test('NanoDrive8 independent supply keeps FM and PCM running while Extension Host is blocked', async function () {
		this.timeout(15000);
		for (const audio of [false, true]) {
			let metrics = [0, 0, 0];
			const worker = fork('-e', [`
				const workerData=JSON.parse(process.argv[1]);
				const metrics=[0,0,0];
				global.suite=()=>{};
				const {Port,codec}=require(workerData.testPath);
				const {NanoDriveConnection}=require(workerData.connectionPath);
				const {runNanoDriveService}=require(workerData.servicePath);
				const port=new Port(); port.detectUnderflow=true;
				const write=port.write.bind(port);
				port.write=async bytes=>{ await write(bytes); const request=port.commands.at(-1);
					if(request.command===(workerData.audio?'audioData':'fmBurst')) metrics[0]++;
					if(request.command==='audioStatus' && port.underflowed) metrics[1]=1;
				};
				let position=0;
				const generate=async params=>{
					if(params.operation==='upload') {
						if(params.asset==='pdx' && params.bytes.length) require('node:assert/strict').deepEqual(params.bytes,[1,2,3]);
						return null;
					}
					if(params.operation==='playbackStop') return null;
					if(params.operation==='playbackInfo') return {audio:workerData.audio,pdxName:workerData.audio?'drums':null};
					if(params.operation==='playbackInit') {position=0;return {audio:workerData.audio};}
					if(params.operation==='playbackNext') {
						position+=workerData.audio?160:882;
						const command=workerData.audio?'audioData':'fmBurst';
						return {bytes:Uint8Array.from([0,...Buffer.from(JSON.stringify({command,requestId:params.requestId,position,ended:false})),0]),
							count:1,position,ended:false,...(workerData.audio?{}:{fm:true,synchronize:false})};
					}
					return codec(params);
				};
				const connection=new NanoDriveConnection(generate,()=>{},async()=>port,100,undefined,
					state=>{if(state.playing) metrics[2]=1;},message=>process.send({type:'failure',message}));
				runNanoDriveService(connection,event=>process.send(event));
				process.on('message',message=>{if(message.type==='metrics')process.send({type:'metrics',metrics});});
			`, JSON.stringify({ audio, testPath: path.join(__dirname, 'nanodrive.test.js'),
				connectionPath: path.join(__dirname, '..', 'nanodrive.js'), servicePath: path.join(__dirname, '..', 'nanodriveThread.js') })],
			{ execArgv: [], serialization: 'advanced', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
			const replies = new Map<number, { resolve: () => void; reject: (error: Error) => void }>();
			const failures: string[] = [];
			let metricReply: (() => void) | undefined;
			worker.on('message', (event: NanoDriveThreadEvent | { type: 'metrics'; metrics: number[] } | { type: 'failure'; message: string }) => {
				if (event.type === 'metrics') { metrics = event.metrics; metricReply?.(); }
				if (event.type === 'asset') { worker.send({ asset: event.id, bytes: Buffer.from([99, 1, 2, 3, 99]).subarray(1, 4) }); }
				if (event.type === 'failure') { failures.push(event.message); }
				if (event.type === 'reply') {
					const pending = replies.get(event.id); replies.delete(event.id);
					if (event.error) { pending?.reject(new Error(event.error)); } else { pending?.resolve(); }
				}
			});
			worker.on('error', error => { for (const pending of replies.values()) { pending.reject(error instanceof Error ? error : new Error(String(error))); } });
			let id = 0;
			const call = (method: string, args: unknown[] = []) => new Promise<void>((resolve, reject) => {
				const requestId = id++; replies.set(requestId, { resolve, reject }); worker.send({ id: requestId, method, args });
			});
			const readMetrics = () => new Promise<void>(resolve => { metricReply = resolve; worker.send({ type: 'metrics' }); });
			try {
				await call('connect', ['test']);
				const playing = call('startPlayback', ['A c1', true, {}]);
				for (let attempt = 0; attempt < 200 && metrics[2] === 0; attempt++) { await new Promise(resolve => setTimeout(resolve, 5)); await readMetrics(); }
				assert.strictEqual(metrics[2], 1);
				const before = metrics[0]!;
				const until = performance.now() + 600;
				while (performance.now() < until) { Math.sqrt(performance.now()); }
				await readMetrics();
				assert.ok(metrics[0]! - before >= 20, `Supply must continue independently (audio=${audio})`);
				assert.strictEqual(metrics[1], 0, 'No simulated PCM underflow');
				await call('setMuted', [257]); await call('setVolume', [.5]);
				await call('stopPlayback'); await playing; await call('disconnect');
				assert.deepStrictEqual(failures, []);
			} finally { await new Promise<void>(resolve => { worker.once('exit', () => resolve()); worker.kill(); }); }
		}
	});

	test('NanoDrive8 child service survives native serial receive callbacks', async function () {
		this.timeout(20000);
		if (process.platform !== 'linux') { this.skip(); }
		const extension = vscode.extensions.all.find(extension => extension.packageJSON.name === 'mmlx-lsp'); assert.ok(extension);
		const entry = vscode.Uri.joinPath(extension.extensionUri, 'dist', 'nanodriveThread.js').fsPath;
		const wasmPath = vscode.Uri.joinPath(extension.extensionUri, 'server', 'target', 'wasm32-wasip1-threads', 'release', 'mmlx-nanodrive.wasm').fsPath;
		const clientPath = path.join(__dirname, '..', 'nanodriveThreadClient.js');
		const script = `
import os,pty,subprocess,json,sys
master,slave=pty.openpty()
source="const {NanoDriveThreadClient}=require("+json.dumps(sys.argv[2])+");const client=new NanoDriveThreadClient("+json.dumps(sys.argv[3])+","+json.dumps(sys.argv[4])+",()=>{},()=>{},()=>{},()=>{},()=>{},()=>{});(async()=>{await client.connect("+json.dumps(os.ttyname(slave))+");console.log(JSON.stringify(client.state));await client.dispose();})().catch(error=>{console.error(error);process.exitCode=1;});"
child=subprocess.Popen([sys.argv[1],'-e',source],stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True)
try:
 os.read(master,4096)
 os.write(master,b'\\0invalid response\\0')
 output,error=child.communicate(timeout=12)
 print(json.dumps({'code':child.returncode,'stdout':output,'stderr':error}))
finally:
 if child.poll() is None: child.kill();child.wait()
 os.close(master);os.close(slave)
`;
		const output = await new Promise<string>((resolve, reject) => {
			execFile('python3', ['-c', script, process.execPath, clientPath, entry, wasmPath],
				{ timeout: 15000, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } },
				(error, stdout) => { if (error) { reject(error); } else { resolve(stdout); } });
		});
		const result = JSON.parse(output) as { code: number; stdout: string; stderr: string };
		assert.strictEqual(result.code, 0, JSON.stringify(result));
		const state = JSON.parse(result.stdout) as { connected: boolean; error: string };
		assert.strictEqual(state.connected, false);
		assert.match(state.error, /timed out/i);
		assert.ok(!result.stderr.includes('FATAL ERROR'), result.stderr);
	});

	test('NanoDrive8 worker correlates split replies and cancels pending calls on shutdown or failure', async function () {
		this.timeout(15000);
		const extension = vscode.extensions.all.find(extension => extension.packageJSON.name === 'mmlx-lsp');
		assert.ok(extension);
		let creates = 0; let closes = 0; let mode = 'reply';
		const stdout = new vscode.EventEmitter<Uint8Array>();
		const stderr = new vscode.EventEmitter<Uint8Array>();
		const requests: number[] = []; const errors: string[] = [];
		let sent!: () => void;
		const frame = (kind: number, body: Buffer) => {
			const header = Buffer.alloc(5); header[0] = kind; header.writeUInt32LE(body.length, 1);
			return Buffer.concat([header, body]);
		};
		const wasm = { createProcess: async () => {
			creates++;
			let exited!: (code: number) => void;
			const finished = new Promise<number>(resolve => { exited = resolve; });
			return { stdout: { onData: stdout.event }, stderr: { onData: stderr.event },
				stdin: { write: async (input: string) => {
					const request = JSON.parse(input);
					if (mode === 'hang') { sent(); return; }
					if (mode === 'oversized') { const header = Buffer.alloc(5); header[0] = 2; header.writeUInt32LE(65537, 1); stdout.fire(header); return; }
					requests.push(request.id);
					if (requests.length !== 2) { return; }
					const raw = Buffer.alloc(7); raw.writeUInt32LE(requests[0]!, 0); raw.writeUInt16LE(65535, 4); raw[6] = 42;
					const response = Buffer.concat([frame(1, Buffer.from(JSON.stringify({ id: requests[1], result: null }))), frame(2, raw)]);
					stdout.fire(response.subarray(0, 7)); stdout.fire(response.subarray(7));
				} }, run: () => finished, terminate: async () => { closes++; exited(0); return 0; } };
		} } as unknown as Wasm;
		const worker = new NanoDriveWorker(extension.extensionUri, wasm, error => errors.push(error));
		const params = { operation: 'encode' as const, command: 'getInfo' as const, requestId: 0, payload: [] };
		try {
			assert.deepStrictEqual(await Promise.all([worker.request(params), worker.request(params)]), [{ bytes: Uint8Array.of(42) }, null]);
			assert.strictEqual(creates, 1);
			mode = 'hang'; const entered = new Promise<void>(resolve => { sent = resolve; });
			const pending = worker.request(params); const canceled = assert.rejects(pending, /stopped/);
			await entered; await worker.dispose(); await canceled;
			assert.strictEqual(closes, 1); assert.deepStrictEqual(errors, []);
			mode = 'oversized'; await assert.rejects(worker.request(params), /Invalid.*frame/);
			assert.strictEqual(creates, 2); assert.strictEqual(closes, 2); assert.strictEqual(errors.length, 1);
		} finally { await worker.dispose(); stdout.dispose(); stderr.dispose(); }
	});

	test('NanoDrive8 dedicated WASM encodes handshake and stateful keyboard frames without LSP', async function () {
		this.timeout(20000);
		const extension = vscode.extensions.all.find(extension => extension.packageJSON.name === 'mmlx-lsp');
		assert.ok(extension);
		const wasm = await Wasm.load();
		const worker = new NanoDriveWorker(extension.extensionUri, wasm);
		try {
			const request = [0, 7, 0x4e, 0x44, 1, 1, 1, 1, 2, 3, 6, 0x4e, 0x44, 0x38, 0x44, 0xb9, 0];
			const response = [7, 0x4e, 0x44, 1, 2, 1, 1, 2, 4, 1, 6, 0x4e, 0x44, 0x38, 0x14, 0xfa];
			assert.deepStrictEqual(await worker.request(
				{ operation: 'encode', command: 'ping', requestId: 1, payload: [0x4e, 0x44, 0x38] }), { bytes: Uint8Array.from(request) });
			assert.deepStrictEqual(await worker.request({ operation: 'decode', body: response, request }), { status: 0 });
			response[response.length - 1] ^= 1;
			assert.strictEqual(await worker.request({ operation: 'decode', body: response, request }), null);
			const voice = { algorithm: 7, feedback: 0, operatorMask: 15,
				operators: Array.from({ length: 4 }, () => ({ ar: 31, d1r: 0, d2r: 0, rr: 15, d1l: 0, tl: 32, ks: 0, mul: 1, dt1: 0, dt2: 0, ame: 0 })) };
			const input = async (command: Parameters<typeof nanoDriveTestCodec>[0] & { operation: 'audition' }) => {
				const result = await worker.request(command);
				assert.ok(result && 'bytes' in result); return result;
			};
			const audition = (command: Extract<Parameters<typeof nanoDriveTestCodec>[0], { operation: 'audition' }>['command'], session = 5) =>
				input({ operation: 'audition', session, requestId: 10, command });
			const initialized = await audition({ type: 'init', voice });
			assert.strictEqual(initialized.count, 3);
			assert.strictEqual(initialized.bytes.filter(byte => byte === 0).length, 6);
			for (const attenuation of [0, 6, 96]) {
				const result = await worker.request({ operation: 'encode', command: 'setOutputVolume', requestId: 42, payload: [attenuation] });
				assert.ok(result && 'bytes' in result && result.bytes.length > 0);
			}
			await assert.rejects(worker.request({ operation: 'encode', command: 'setOutputVolume', requestId: 42, payload: [97] }));
			await worker.request({ operation: 'voiceTestInit', session: 5, mml: 'MH0,200,64,0,5,0,1 t240 o4 c16', voice });
			let testEnded = false; let lfoWrite = false;
			const sensitivity = new Set<number>();
			for (let index = 0; index < 100; index++) {
				const chunk = await worker.request({ operation: 'voiceTestNext', session: 5, requestId: index * 128 });
				assert.ok(chunk && 'bytes' in chunk && chunk.fm === true);
				lfoWrite ||= Buffer.from(chunk.bytes).includes(Buffer.from([24, 200]));
				for (let channel = 0; channel < 8; channel++) {
					if (Buffer.from(chunk.bytes).includes(Buffer.from([0x38 + channel, 0x50]))) { sensitivity.add(channel); }
				}
				if (chunk.ended) { testEnded = true; break; }
			}
			assert.ok(testEnded && lfoWrite);
			assert.strictEqual(sensitivity.size, 8, 'MML configures all eight channels');
			const restored = await worker.request({ operation: 'voiceTestStop', session: 5, requestId: 100 });
			assert.ok(restored && 'bytes' in restored && restored.count! > 0);
			for (let channel = 0; channel < 8; channel++) {
				const note = await audition({ type: 'noteOn', source: 0, channel: 0, note: 60 + channel, velocity: 127 });
				assert.ok(Buffer.from(note.bytes).includes(Buffer.from([0x38 + channel, 0x50])), 'Keyboard NoteOn retains MML LFO sensitivity');
			}
			await audition({ type: 'allOff' });
			await assert.rejects(worker.request({ operation: 'voiceTestInit', session: 5, mml: 'invalid???', voice }));
			const on = await audition({ type: 'noteOn', source: 0, channel: 0, note: 69, velocity: 127 });
			assert.strictEqual(on.count, 1); assert.ok(on.bytes.length > 50);
			const bent = await audition({ type: 'pitchBend', source: 0, channel: 0, value: 10240 });
			assert.strictEqual(bent.count, 1); assert.ok(bent.bytes.length <= 24);
			assert.ok(Buffer.from(bent.bytes).includes(Buffer.from([0x28, 0x48, 0x30, 148])));
			assert.deepStrictEqual(await audition({ type: 'pitchBend', source: 0, channel: 0, value: 10240 }), { bytes: new Uint8Array(0), count: 0 });
			const off = await audition({ type: 'noteOff', source: 0, channel: 0, note: 69 });
			assert.strictEqual(off.count, 1); assert.ok(off.bytes.length <= 24);
			assert.deepStrictEqual(await audition({ type: 'noteOff', source: 0, channel: 0, note: 69 }), { bytes: new Uint8Array(0), count: 0 });
			await assert.rejects(audition({ type: 'allOff' }, 6), /Stale/);
			assert.strictEqual((await audition({ type: 'stop' })).count, 1);
			await assert.rejects(audition({ type: 'noteOn', source: 0, channel: 0, note: 69, velocity: 127 }), /not initialized/);
			await worker.dispose();
			assert.deepStrictEqual(await worker.request({ operation: 'encode', command: 'ping', requestId: 1, payload: [0x4e, 0x44, 0x38] }), { bytes: Uint8Array.from(request) });
			const pending = worker.request({ operation: 'encode', command: 'getInfo', requestId: 1, payload: [] });
			const canceled = assert.rejects(pending, /stopped/);
			await worker.dispose(); await canceled;
		} finally { await worker.dispose(); }
	});

	test('NanoDrive8 dedicated WASM uses timed FM-only binary bursts without unused PDX or ADPCM', async function () {
		this.timeout(20000);
		const extension=vscode.extensions.all.find(extension=>extension.packageJSON.name==='mmlx-lsp'); assert.ok(extension);
		const worker=new NanoDriveWorker(extension.extensionUri,await Wasm.load());
		try {
			const source=new TextEncoder().encode('#pcmfile "unused"\n' + playbackSource.replace('A t120 @1 o4 l8 cdef', 'A t120 @1 p3 o4 r4 c4\nH @1 p3 o5 r4 d4\nP r2'));
			await worker.request({ operation:'upload',asset:'source',offset:0,bytes:Array.from(source) });
			assert.deepStrictEqual(await worker.request({ operation:'playbackInfo' }),{ audio:false,pdxName:null });
			assert.deepStrictEqual(await worker.request({ operation:'playbackInit',looped:false,muted:257 }),{ audio:false });
			let position=0; let synchronized=false; let ended=false; let maskApplied=false;
			const keys: FmKeyEvent[] = [];
			for(let index=0;index<100;index++) {
				const result=await worker.request({ operation:'playbackNext',requestId:index*128 });
				assert.ok(result && 'bytes' in result && result.bytes instanceof Uint8Array && result.fm===true);
				assert.ok(result.position!>=position && result.count!>=0); position=result.position!;
				if (result.bytes.length) {
					const filtered = await worker.request({ operation: 'playbackFilter', bytes: Array.from(result.bytes) });
					assert.ok(filtered && 'bytes' in filtered && filtered.bytes instanceof Uint8Array);
					if (!maskApplied && !Buffer.from(filtered.bytes).equals(Buffer.from(result.bytes))) {
						maskApplied = true;
						const restored = await worker.request({ operation: 'playbackMute', muted: 0, requestId: 42, position });
						assert.ok(restored && 'bytes' in restored && restored.bytes.length > 0);
						assert.deepStrictEqual(await worker.request({ operation: 'playbackFilter', bytes: Array.from(result.bytes) }), { bytes: result.bytes });
					} else if (maskApplied) { assert.deepStrictEqual(filtered.bytes, result.bytes, 'Unmuted FM frames remain byte-identical'); }
				}
				synchronized ||= result.synchronize===true;
				keys.push(...(result.keys ?? []));
				if(result.ended) { ended=true; break; }
			}
			assert.ok(ended && synchronized && position>20000);
			assert.ok(maskApplied, 'Saved FM mute masks the first actual pan writes');
			assert.ok(keys.some(event => event.channel === 0 && event.note === 60 && event.position > 0.49 && event.position < 0.51), JSON.stringify(keys));
			assert.ok(keys.some(event => event.channel === 7 && event.note === 74 && event.position > 0.49 && event.position < 0.51), JSON.stringify(keys));
			assert.strictEqual(keys.find(event => event.note === 60)?.position, keys.find(event => event.note === 74)?.position);
			assert.ok(keys.some(event => event.note === null));
			await worker.request({ operation:'playbackStop' });
		} finally { await worker.dispose(); }
	});

	test('NanoDrive8 dedicated WASM streams bounded binary playback with large MML and PDX', async function () {
		this.timeout(20000);
		const extension = vscode.extensions.all.find(extension => extension.packageJSON.name === 'mmlx-lsp');
		assert.ok(extension);
		const worker = new NanoDriveWorker(extension.extensionUri, await Wasm.load());
		try {
			const source = new TextEncoder().encode('\n'.repeat(70000) + '#pcmfile "drums"\n' + playbackSource.replace('A t120 @1 o4 l8 cdef', 'A @1 p3 o4 c4\nH @1 p3 o5 d4\nP p3 o1 c4'));
			for (let offset = 0; offset < source.length; offset += 8192) {
				await worker.request({ operation: 'upload', asset: 'source', offset, bytes: Array.from(source.subarray(offset, offset + 8192)) });
			}
			assert.deepStrictEqual(await worker.request({ operation: 'playbackInfo' }), { audio: true, pdxName: 'drums' });
			await assert.rejects(worker.request({ operation: 'playbackInit', looped: false }), /PDX/);
			const pdx = Buffer.alloc(768 + 2048); pdx.writeUInt32BE(768, 9 * 8); pdx.writeUInt32BE(2048, 9 * 8 + 4); pdx.fill(0x77, 768);
			await worker.request({ operation: 'upload', asset: 'pdx', offset: 0, bytes: Array.from(pdx) });
			await worker.request({ operation: 'playbackInit', looped: false, muted: 257 });
			await assert.rejects(worker.request({ operation: 'playbackMute', muted: 512, requestId: 42, position: 0 }), /mask/i);
			let position = 0; let ended = false; let chunks = 0; let maskApplied = false;
			const keys: FmKeyEvent[] = [];
			for (; chunks < 300; chunks++) {
				const result = await worker.request({ operation: 'playbackNext', requestId: chunks * 128 & 65535 });
				assert.ok(result && 'bytes' in result && result.bytes instanceof Uint8Array);
				assert.ok(Number.isInteger(result.count) && result.count! > 0 && result.bytes.length < 65525);
				assert.ok(result.position! > position && result.position! - position <= 160);
				position = result.position!;
				const filtered = await worker.request({ operation: 'playbackFilter', bytes: Array.from(result.bytes) });
				assert.ok(filtered && 'bytes' in filtered && filtered.bytes instanceof Uint8Array);
				if (!maskApplied && !Buffer.from(filtered.bytes).equals(Buffer.from(result.bytes))) {
					maskApplied = true;
					const restored = await worker.request({ operation: 'playbackMute', muted: 0, requestId: 42, position });
					assert.ok(restored && 'bytes' in restored && restored.bytes.length > 0);
					assert.deepStrictEqual(await worker.request({ operation: 'playbackFilter', bytes: Array.from(result.bytes) }), { bytes: result.bytes });
				} else if (maskApplied) { assert.deepStrictEqual(filtered.bytes, result.bytes, 'Unmuted PCM data and timed events remain byte-identical'); }
				keys.push(...(result.keys ?? []));
				if (result.ended) { ended = true; break; }
			}
			assert.ok(ended && chunks > 4 && chunks < 100);
			assert.ok(maskApplied, 'Saved mixed FM/ADPCM mute masks the first actual pan writes');
			assert.ok(keys.some(event => event.channel === 0 && event.note === 60 && event.position === 0));
			assert.ok(keys.some(event => event.channel === 7 && event.note === 74 && event.position === 0));
			assert.ok(keys.some(event => event.note === null));
			await assert.rejects(worker.request({ operation: 'playbackNext', requestId: 0 }), /ended/);
			await worker.request({ operation: 'playbackStop' });
			await assert.rejects(worker.request({ operation: 'playbackNext', requestId: 0 }), /not initialized/);
			for (const adpcmMode of ['through', 'resample', 'lpf'] as const) {
				for (let offset = 0; offset < source.length; offset += 8192) {
					await worker.request({ operation: 'upload', asset: 'source', offset, bytes: Array.from(source.subarray(offset, offset + 8192)) });
				}
				await worker.request({ operation: 'upload', asset: 'pdx', offset: 0, bytes: Array.from(pdx) });
				assert.deepStrictEqual(await worker.request({ operation: 'playbackInit', looped: false, adpcmMode }), { audio: true });
				const chunk = await worker.request({ operation: 'playbackNext', requestId: 0 });
				assert.ok(chunk && 'bytes' in chunk && chunk.bytes instanceof Uint8Array && chunk.position! > 0);
				await worker.request({ operation: 'playbackStop' });
			}
		} finally { await worker.dispose(); }
	});

	test('NanoDrive8 Playback applies Settings ADPCM mode and PDX overrides or discovery', async function () {
		this.timeout(20000);
		const extension = vscode.extensions.all.find(extension => extension.packageJSON.name === 'mmlx-lsp');
		assert.ok(extension);
		assert.strictEqual(extension.packageJSON.contributes.configuration.properties['mmlx.build.adpcmMode'].default, 'resample');
		const folder = vscode.workspace.workspaceFolders![0];
		const configuration = vscode.workspace.getConfiguration('mmlx', folder.uri);
		const keys = ['serial.connection', 'build.adpcmMode', 'build.pdx'];
		const previous = keys.map(key => {
			const setting = configuration.inspect(key);
			return vscode.workspace.workspaceFile ? setting?.workspaceFolderValue : setting?.workspaceValue;
		});
		const directoryName = `nanodrive-playback-${randomUUID()}`;
		const directory = vscode.Uri.joinPath(folder.uri, directoryName);
		const override = vscode.Uri.joinPath(directory, 'override.pdx');
		const context = { extensionUri: extension.extensionUri, subscriptions: [] as vscode.Disposable[] };
		const events = new vscode.EventEmitter<void>(); const messages = new vscode.EventEmitter<unknown>();
		const updates = new vscode.EventEmitter<Record<string, unknown>>();
		const states = new Map<string, Record<string, unknown>>();
		const captured: Parameters<typeof nanoDriveTestCodec>[0][] = [];
		const port = new NanoDriveTestPort();
		const diagnostics: string[] = [];
		let diagnosticChannel: vscode.OutputChannel | undefined;
		let pdxName: string | null = 'drums';
		const provider = new VoiceViewProvider(context as unknown as vscode.ExtensionContext, () => undefined,
			async () => [{ path: '/dev/nanodrive-test' }], async () => [], undefined, undefined, async () => port, async params => {
				captured.push(params);
				if (params.operation === 'upload' || params.operation === 'playbackStop') { return null; }
				if (params.operation === 'playbackInfo') { return { audio: true, pdxName }; }
				if (params.operation === 'playbackInit') { throw new Error('Playback initialization captured'); }
				return nanoDriveTestCodec(params);
			});
		const view = { visible: true, onDidChangeVisibility: events.event, onDidDispose: events.event,
			webview: { cspSource: 'https://test.invalid', asWebviewUri: (uri: vscode.Uri) => uri,
				onDidReceiveMessage: messages.event, postMessage: (message: Record<string, unknown>) => {
					states.set(String(message.type), message); updates.fire(message); return Promise.resolve(true);
				} }
		} as unknown as vscode.WebviewView;
		function waitFor(type: string, predicate: (state: Record<string, unknown>) => boolean): Promise<void> {
			const latest = states.get(type);
			if (latest && predicate(latest)) { return Promise.resolve(); }
			return new Promise((resolve, reject) => {
				const subscription = updates.event(state => {
					if (state.type === type && predicate(state)) { clearTimeout(timer); subscription.dispose(); resolve(); }
				});
				const timer = setTimeout(() => { subscription.dispose(); reject(new Error(`Playback settings timed out: ${type}`)); }, 4000);
			});
		}
		try {
			await vscode.workspace.fs.createDirectory(directory);
			await vscode.workspace.fs.writeFile(override, Uint8Array.of(1, 2, 3));
			await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(directory, 'Drums.PDX'), Uint8Array.of(4, 5, 6));
			await configuration.update('serial.connection', '/dev/nanodrive-test', vscode.ConfigurationTarget.WorkspaceFolder);
			await provider.resolveWebviewView(view); messages.fire({ type: 'ready' });
			await waitFor('serialSettings', state => state.canConnect === true);
			messages.fire({ type: 'setSerialConnection', folder: folder.uri.toString(), connected: true });
			await waitFor('serialSettings', state => state.connected === true);
			let id = 0;
			messages.fire({ type: 'playbackVolume', mode: 'nanodrive8', volume: .5 });
			for (let count = 0; count < 100 && !captured.some(request => request.operation === 'encode' && request.command === 'setOutputVolume'); count++) {
				await new Promise<void>(resolve => setImmediate(resolve));
			}
			assert.ok(captured.some(request => request.operation === 'encode' && request.command === 'setOutputVolume' && request.payload[0] === 6), 'Playback volume reaches the hardware command');
			const volumeRequests = captured.filter(request => request.operation === 'encode' && request.command === 'setOutputVolume').length;
			messages.fire({ type: 'playbackVolume', mode: 'nanodrive8', volume: -1 });
			messages.fire({ type: 'playbackVolume', mode: 'emulation', volume: .2 });
			await new Promise<void>(resolve => setImmediate(resolve));
			assert.strictEqual(captured.filter(request => request.operation === 'encode' && request.command === 'setOutputVolume').length, volumeRequests);
			for (const scenario of [
				{ mode: 'through', pdx: `${directoryName}/override.pdx`, name: 'drums', bytes: [1, 2, 3] },
				{ mode: 'lpf', pdx: override.fsPath, name: null, bytes: [1, 2, 3] },
				{ mode: 'resample', pdx: '', name: 'drums', bytes: [4, 5, 6] }
			]) {
				const input = vscode.Uri.joinPath(directory, `${scenario.mode}.mml`);
				await vscode.workspace.fs.writeFile(input, new TextEncoder().encode(`${scenario.name ? '#pcmfile "drums"\n' : ''}P F2 o1 c4`));
				await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(input));
				await waitFor('playback', state => state.document === input.toString() && state.available === true);
				await configuration.update('build.adpcmMode', scenario.mode, vscode.ConfigurationTarget.WorkspaceFolder);
				await configuration.update('build.pdx', scenario.pdx, vscode.ConfigurationTarget.WorkspaceFolder);
				pdxName = scenario.name;
				const start = captured.length;
				messages.fire({ type: 'playbackAction', action: 'play', mode: 'nanodrive8', id: ++id, document: input.toString(), looped: false });
				await waitFor('playback', state => state.id === id && state.error === 'Playback initialization captured');
				assert.deepStrictEqual(captured.slice(start).find(request => request.operation === 'playbackInit'), {
					operation: 'playbackInit', looped: false, adpcmMode: scenario.mode
				});
				assert.deepStrictEqual(captured.slice(start).filter(request => request.operation === 'upload' && request.asset === 'pdx').at(-1), {
					operation: 'upload', asset: 'pdx', offset: 0, bytes: scenario.bytes
				});
				if (!diagnosticChannel) {
					diagnosticChannel = context.subscriptions.find(subscription => 'name' in subscription && subscription.name === 'mmlx NanoDrive8') as vscode.OutputChannel | undefined;
					assert.ok(diagnosticChannel);
					const append = diagnosticChannel.appendLine.bind(diagnosticChannel);
					diagnosticChannel.appendLine = message => { diagnostics.push(message); append(message); };
				} else {
					assert.match(diagnostics.at(-1)!, /NanoDrive8 playback failed: Playback initialization captured/);
					assert.ok(diagnostics.at(-1)!.includes(`"adpcmMode":"${scenario.mode}"`));
				}
			}
			assert.strictEqual(diagnostics.length, 2);
		} finally {
			provider.dispose(); for (const subscription of context.subscriptions) { subscription.dispose(); }
			for (let index = 0; index < keys.length; index++) { await configuration.update(keys[index], previous[index], vscode.ConfigurationTarget.WorkspaceFolder); }
			await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
			await vscode.workspace.fs.delete(directory, { recursive: true });
			events.dispose(); messages.dispose(); updates.dispose();
		}
	});

	test('NanoDrive8 Settings connect, lock configuration and release ports on changes or disposal', async function () {
		this.timeout(20000);
		const extension = vscode.extensions.all.find(extension => extension.packageJSON.name === 'mmlx-lsp');
		assert.ok(extension);
		const folder = vscode.workspace.workspaceFolders![0];
		const configuration = vscode.workspace.getConfiguration('mmlx', folder.uri);
		const setting = configuration.inspect<string>('serial.connection');
		const previous = vscode.workspace.workspaceFile ? setting?.workspaceFolderValue : setting?.workspaceValue;
		const midiSetting = configuration.inspect<string>('midi.input');
		const previousMidi = vscode.workspace.workspaceFile ? midiSetting?.workspaceFolderValue : midiSetting?.workspaceValue;
		const context = { extensionUri: extension.extensionUri, subscriptions: [] as vscode.Disposable[] };
		const events = new vscode.EventEmitter<void>(); const messages = new vscode.EventEmitter<unknown>();
		const visibility = new vscode.EventEmitter<void>();
		type SerialState = { type: string; folder: string; connection: string; connected: boolean; connecting: boolean;
			closing: boolean; loading: boolean; editable: boolean; canConnect: boolean; firmware: string; error: string; id?: number; value?: number };
		const updates = new vscode.EventEmitter<SerialState>(); let latest: SerialState | undefined;
		const outputs: SerialState[] = [];
		const pitchUpdates: number[] = [];
		const expectedBends = (value: number) => [
			{ type: 'pitchBend', source: 0, channel: 0, value },
			...Array.from({ length: 16 }, (_unused, channel) => ({ type: 'pitchBend', source: 1, channel, value }))
		];
		const opened: NanoDriveTestPort[] = []; let available = [{ path: '/dev/nanodrive-test' }];
		const input = Object.assign(new NodeEventEmitter(), {
			getPortCount: () => 1, getPortName: () => 'Pitch bend test',
			ignoreTypes: () => {}, openPort: () => {}, destroy: () => { input.removeAllListeners(); }
		});
		let midiConnected = false;
		const provider = new VoiceViewProvider(context as unknown as vscode.ExtensionContext, () => undefined,
			async () => available, async () => ['Pitch bend test'], async () => input, undefined, async () => {
				const port = new NanoDriveTestPort(); opened.push(port); return port;
			}, nanoDriveTestCodec);
		const view = { visible: true, onDidChangeVisibility: visibility.event, onDidDispose: events.event,
			webview: { cspSource: 'https://test.invalid', asWebviewUri: (uri: vscode.Uri) => uri,
				onDidReceiveMessage: messages.event, postMessage: (message: SerialState) => {
					if (message.type === 'serialSettings') { latest = message; updates.fire(message); }
					if (message.type === 'outputConnection') { outputs.push(message); updates.fire(message); }
					if (message.type === 'midiSettings') { midiConnected = message.connected; }
					if (message.type === 'pitchBend') { pitchUpdates.push(message.value!); }
					return Promise.resolve(true);
				} }
		} as unknown as vscode.WebviewView;
		function waitFor(predicate: (state: SerialState) => boolean, type = 'serialSettings'): Promise<SerialState> {
			const existing = type === 'serialSettings' ? latest : outputs.at(-1);
			if (existing && predicate(existing)) { return Promise.resolve(existing); }
			return new Promise((resolve, reject) => {
				const subscription = updates.event(state => {
					if (state.type === type && predicate(state)) { clearTimeout(timer); subscription.dispose(); resolve(state); }
				});
				const timer = setTimeout(() => { subscription.dispose(); reject(new Error(`NanoDrive8 settings timed out: ${predicate}; ${JSON.stringify(latest)}; ${JSON.stringify(opened.map(port => port.commands))}`)); }, 4000);
			});
		}
		try {
			await configuration.update('serial.connection', '/dev/nanodrive-test', vscode.ConfigurationTarget.WorkspaceFolder);
			await configuration.update('midi.input', 'Pitch bend test', vscode.ConfigurationTarget.WorkspaceFolder);
			await provider.resolveWebviewView(view); messages.fire({ type: 'ready' });
			await waitFor(state => state.canConnect); assert.strictEqual(opened.length, 0);
			messages.fire({ type: 'setSerialConnection', folder: 'file:///wrong', connected: true });
			assert.strictEqual(opened.length, 0);
			messages.fire({ type: 'setSerialConnection', folder: folder.uri.toString(), connected: true });
			const connected = await waitFor(state => state.connected);
			assert.strictEqual(connected.firmware, '1.0b8'); assert.ok(!connected.editable);
			assert.match(view.title!, /Connected/); assert.match(view.badge!.tooltip, /NanoDrive8/);
			messages.fire({ type: 'setOutputConnection', target: 'keyboard', mode: 'nanodrive8', id: 1, connected: true });
			await waitFor(state => state.id === 1 && state.connected, 'outputConnection');
			assert.strictEqual(opened[0].commands.at(-2)?.input?.type, 'init');
			const count = opened[0].commands.length;
			messages.fire({ type: 'emulationNote', event: 'noteOn', note: 69, velocity: 100, id: 0 });
			messages.fire({ type: 'emulationNote', event: 'noteOn', note: 128, velocity: 100, id: 1 });
			await new Promise<void>(resolve => setImmediate(resolve)); assert.strictEqual(opened[0].commands.length, count);
			messages.fire({ type: 'emulationNote', event: 'noteOn', note: 69, velocity: 100, id: 1 });
			messages.fire({ type: 'emulationNote', event: 'noteOff', note: 69, velocity: 0, id: 1 });
			await new Promise<void>(resolve => setImmediate(resolve));
			assert.deepStrictEqual(opened[0].commands.slice(count).map(request => request.input?.type), ['noteOn', 'noteOff']);
			const bendStart = opened[0].commands.length;
			for (const value of [9000, 10000, 10240]) { messages.fire({ type: 'emulationNote', event: 'pitchBend', value, id: 1 }); }
			messages.fire({ type: 'emulationNote', event: 'pitchBend', value: 16384, id: 1 });
			messages.fire({ type: 'emulationNote', event: 'pitchBend', value: 0, id: 0 });
			messages.fire({ type: 'emulationNote', event: 'noteOn', note: 70, velocity: 100, id: 1 });
			messages.fire({ type: 'emulationNote', event: 'noteOff', note: 70, velocity: 0, id: 1 });
			await new Promise<void>(resolve => setImmediate(resolve));
			assert.deepStrictEqual(opened[0].commands.slice(bendStart).map(request => request.input), [
				...expectedBends(10240),
				{ type: 'noteOn', source: 0, channel: 0, note: 70, velocity: 100 },
				{ type: 'noteOff', source: 0, channel: 0, note: 70, velocity: 0 }
			]);
			const timedBendStart = opened[0].commands.length;
			messages.fire({ type: 'emulationNote', event: 'pitchBend', value: 0, id: 1 });
			await new Promise<void>(resolve => setTimeout(resolve, 30));
			assert.deepStrictEqual(opened[0].commands.slice(timedBendStart).map(request => request.input), expectedBends(0));
			messages.fire({ type: 'setMidiInputConnection', folder: folder.uri.toString(), connected: true });
			await new Promise<void>(resolve => setImmediate(resolve));
			assert.ok(midiConnected);
			input.emit('messageBuffer', 0, Buffer.from([0xe3, 0, 80]));
			input.emit('noteon', 69, 100, { channel: 3 });
			input.emit('noteoff', 69, 0, { channel: 3 });
			await new Promise<void>(resolve => setImmediate(resolve));
			assert.deepStrictEqual(opened[0].commands.at(-4)?.input, { type: 'pitchBend', source: 1, channel: 3, value: 10240 });
			assert.deepStrictEqual(opened[0].commands.at(-3)?.input, { type: 'pitchBend', source: 0, channel: 0, value: 10240 });
			assert.strictEqual(pitchUpdates.at(-1), 10240);
			input.emit('noteon', 69, 100, { channel: 3 });
			await new Promise<void>(resolve => setImmediate(resolve));
			const wheelMidiStart = opened[0].commands.length;
			const pitchDisplayStart = pitchUpdates.length;
			messages.fire({ type: 'emulationNote', event: 'pitchBend', value: 12000, id: 1 });
			input.emit('noteon', 72, 100, { channel: 5 });
			await new Promise<void>(resolve => setImmediate(resolve));
			assert.deepStrictEqual(opened[0].commands.slice(wheelMidiStart).map(request => request.input), [
				...expectedBends(12000), { type: 'noteOn', source: 1, channel: 5, note: 72, velocity: 100 }
			]);
			assert.strictEqual(pitchUpdates.length, pitchDisplayStart);
			input.emit('noteoff', 69, 0, { channel: 3 });
			input.emit('noteoff', 72, 0, { channel: 5 });
			messages.fire({ type: 'emulationNote', event: 'pitchBend', value: 8192, id: 1 });
			input.emit('messageBuffer', 0, Buffer.from([0xe3, 0, 80]));
			input.emit('noteon', 69, 100, { channel: 3 });
			await new Promise<void>(resolve => setImmediate(resolve));
			const hideStart = opened[0].commands.length;
			Object.assign(view, { visible: false }); visibility.fire();
			await new Promise<void>(resolve => setImmediate(resolve));
			assert.deepStrictEqual(opened[0].commands.slice(hideStart).map(request => request.input), [{ type: 'allOff', source: 0 }]);
			assert.strictEqual(pitchUpdates.at(-1), 10240);
			Object.assign(view, { visible: true });
			messages.fire({ type: 'setOutputConnection', target: 'keyboard', mode: 'nanodrive8', id: 1, connected: false });
			await waitFor(state => state.id === 1 && !state.connected && !state.connecting, 'outputConnection');
			assert.ok(opened[0].isOpen && latest?.connected);
			assert.strictEqual(opened[0].commands.at(-2)?.input?.type, 'stop');
			messages.fire({ type: 'updateSerialConnection', folder: folder.uri.toString(), value: '' });
			assert.strictEqual(vscode.workspace.getConfiguration('mmlx', folder.uri).get('serial.connection'), '/dev/nanodrive-test');
			messages.fire({ type: 'setSerialConnection', folder: folder.uri.toString(), connected: false });
			await waitFor(state => !state.connected && !state.closing && state.canConnect);
			assert.ok(!opened[0].isOpen); assert.strictEqual(opened[0].commands.at(-1)?.command, 'reset');
			messages.fire({ type: 'setSerialConnection', folder: folder.uri.toString(), connected: true });
			await waitFor(state => state.connected);
			const reconnectStart = opened[1].commands.length;
			messages.fire({ type: 'setOutputConnection', target: 'keyboard', mode: 'nanodrive8', id: 2, connected: true });
			await waitFor(state => state.id === 2 && state.connected, 'outputConnection');
			input.emit('noteon', 69, 100, { channel: 3 });
			input.emit('noteoff', 69, 0, { channel: 3 });
			await new Promise<void>(resolve => setImmediate(resolve));
			assert.deepStrictEqual(opened[1].commands.slice(reconnectStart).filter(request => request.input && 'source' in request.input && request.input.source === 1).map(request => request.input), [
				{ type: 'pitchBend', source: 1, channel: 3, value: 10240 },
				{ type: 'noteOn', source: 1, channel: 3, note: 69, velocity: 100 },
				{ type: 'noteOff', source: 1, channel: 3, note: 69 }
			]);
			available = []; messages.fire({ type: 'getSerialPorts' });
			await waitFor(state => !state.loading && !state.closing && /no longer available/.test(state.error));
			assert.ok(!opened[1].isOpen);
			assert.strictEqual(outputs.at(-1)?.connected, false);
			available = [{ path: '/dev/nanodrive-test' }]; messages.fire({ type: 'getSerialPorts' });
			await waitFor(state => state.canConnect);
			messages.fire({ type: 'setSerialConnection', folder: folder.uri.toString(), connected: true });
			await waitFor(state => state.connected);
			await configuration.update('serial.connection', '/dev/changed', vscode.ConfigurationTarget.WorkspaceFolder);
			await waitFor(state => !state.closing && !state.connected && state.connection === '/dev/changed');
			assert.ok(!opened[2].isOpen);
			await configuration.update('serial.connection', '/dev/nanodrive-test', vscode.ConfigurationTarget.WorkspaceFolder);
			await waitFor(state => state.canConnect);
			messages.fire({ type: 'setSerialConnection', folder: folder.uri.toString(), connected: true });
			await waitFor(state => state.connected);
			const close = opened[3].close.bind(opened[3]);
			const closed = new Promise<void>(resolve => { opened[3].close = async () => { await close(); resolve(); }; });
			for (const property of ['title', 'badge']) {
				Object.defineProperty(view, property, { set: () => { throw new Error('Disposed view marker must not be updated'); } });
			}
			events.fire(); await closed;
			assert.ok(!opened[3].isOpen);
		} finally {
			provider.dispose(); for (const subscription of context.subscriptions) { subscription.dispose(); }
			await configuration.update('serial.connection', previous, vscode.ConfigurationTarget.WorkspaceFolder);
			await configuration.update('midi.input', previousMidi, vscode.ConfigurationTarget.WorkspaceFolder);
			events.dispose(); visibility.dispose(); messages.dispose(); updates.dispose();
		}
	});

	test('NanoDrive8 Keyboard Webview uses serial availability without browser audio', async function () {
		this.timeout(15000);
		const extension = vscode.extensions.all.find(extension => extension.packageJSON.name === 'mmlx-lsp');
		assert.ok(extension);
		const media = vscode.Uri.joinPath(extension.extensionUri, 'assets', 'webview');
		const icons = vscode.Uri.joinPath(extension.extensionUri, 'assets', 'icon');
		const panel = vscode.window.createWebviewPanel('nanodrive-keyboard-test', 'NanoDrive8 Keyboard test', vscode.ViewColumn.Active,
			{ enableScripts: true, localResourceRoots: [media, icons] });
		const nonce = randomUUID();
		let listener: vscode.Disposable | undefined;
		try {
			const result = new Promise<void>((resolve, reject) => {
				listener = panel.webview.onDidReceiveMessage(message => {
					if (message.type === 'ready') { void panel.webview.postMessage({ type: 'nanodriveProbe' }); }
					else if (message.type === 'nanodriveResult') { clearTimeout(timer); resolve(); }
					else if (message.type === 'nanodriveFailure') { clearTimeout(timer); reject(new Error(message.error)); }
				});
				const timer = setTimeout(() => reject(new Error('NanoDrive8 Keyboard Webview timed out')), 10000);
			});
			const template = new TextDecoder().decode(await vscode.workspace.fs.readFile(vscode.Uri.joinPath(media, 'voice.html')));
			panel.webview.html = template.replaceAll('{{cspSource}}', panel.webview.cspSource).replaceAll('{{nonce}}', nonce)
				.replaceAll('{{iconUri}}', panel.webview.asWebviewUri(vscode.Uri.joinPath(icons, 'mmlx.png')).toString())
				.replaceAll('{{styleUri}}', panel.webview.asWebviewUri(vscode.Uri.joinPath(media, 'voice.css')).toString())
				.replaceAll('{{scriptUri}}', panel.webview.asWebviewUri(vscode.Uri.joinPath(media, 'voice.js')).toString())
				.replace('</head>', `<script nonce="${nonce}">
					const nativeAcquire = acquireVsCodeApi; const messages = []; let api; let audioContexts = 0; let userActivated = false; let allowPlaybackAudio = false;
					window.acquireVsCodeApi = () => {
						api = nativeAcquire();
						return { ...api, getState: () => ({ voiceTestMml: 't120 o4 l8 cdefgab>c4' }), postMessage: message => { messages.push(message); api.postMessage(message); } };
					};
					Object.defineProperty(navigator, 'userActivation', { configurable: true, value: {
						get hasBeenActive() { return userActivated; }, get isActive() { return userActivated; }
					} });
					window.AudioContext = class {
						constructor() {
							audioContexts++;
							if (!allowPlaybackAudio) throw new Error('Unexpected browser audio');
							this.state = 'suspended'; this.sampleRate = 48000; this.destination = {};
							this.audioWorklet = { addModule: async () => {} };
						}
						async resume() { this.state = 'running'; }
						async close() { this.state = 'closed'; }
						createGain() { return { gain: { value: 0, setTargetAtTime() {} }, connect() {} }; }
					};
					window.AudioWorkletNode = class {
						constructor() { this.port = { postMessage() {} }; }
						connect() { return this; }
						disconnect() {}
					};
					const send = data => window.dispatchEvent(new MessageEvent('message', { data }));
					const check = (condition, message) => { if (!condition) throw new Error(message); };
					window.addEventListener('message', event => {
						if (event.data?.type !== 'nanodriveProbe') return;
						const run = async () => { try {
							const playbackTab = document.getElementById('playback-tab');
							check(playbackTab.textContent.trim() === 'Playback' && !playbackTab.querySelector('[role="img"]'), 'Playback has no construction mark');
							playbackTab.click();
							const timelineDetails = document.getElementById('playback-timeline');
							const timelineSummary = timelineDetails.querySelector('summary');
							check(timelineDetails.open && timelineSummary.textContent.includes('MML Timeline'), 'The timeline opens by default with a keyboard-style disclosure header');
							timelineSummary.click();
							check(!timelineDetails.open, 'The timeline chart can be collapsed from its heading');
							timelineSummary.click();
							check(timelineDetails.open, 'The timeline chart can be expanded again');
							const channels = document.getElementById('playback-channels');
							const rows = channels.querySelectorAll('.playback-channel');
							check(rows.length === 9 && rows[8].getAttribute('aria-label') === 'ADPCM', 'Eight FM channels and one mixed ADPCM channel');
							check([...rows].slice(0, 8).map(row => row.querySelector('.playback-channel-name').textContent).join(', ') === 'FM A, FM B, FM C, FM D, FM E, FM F, FM G, FM H'
								&& [...rows].slice(0, 8).map(row => row.getAttribute('aria-label')).join(', ') === 'FM A, FM B, FM C, FM D, FM E, FM F, FM G, FM H',
							'Playback FM channels use MML track labels A-H');
							check(channels.querySelectorAll('button:disabled').length === 18, 'Unavailable playback disables channel controls');
							const frame = getComputedStyle(channels);
							const transport = getComputedStyle(document.querySelector('.playback-transport'));
							check(frame.borderRadius === transport.borderRadius && frame.borderTopColor === transport.borderTopColor && frame.backgroundColor === transport.backgroundColor, 'Channel frame matches transport');
							let previousVisibleKeys = 0;
							for (const width of [300, 460, 960]) {
								channels.style.width = width + 'px';
								await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
								for (const row of rows) {
									const piano = row.querySelector('.playback-channel-piano');
									check(piano.children.length === 88 && piano.firstElementChild.dataset.note === '21' && piano.lastElementChild.dataset.note === '108', '88-key A0 to C8 range');
									check(piano.querySelectorAll('.playback-key-white').length === 52 && piano.querySelectorAll('.playback-key-black').length === 36, 'Standard piano key distribution');
									check(piano.querySelector('.playback-key-white').getBoundingClientRect().width === 14, 'Key width remains fixed at every panel width');
									check(getComputedStyle(piano).overflowX === 'hidden', 'Narrow keyboards clip without horizontal scrolling');
									if (width === 960) { check(piano.lastElementChild.getBoundingClientRect().right <= piano.getBoundingClientRect().right - 1, 'All 88 keys fit in wide panels'); }
									check(row.getBoundingClientRect().height === 46 && piano.getBoundingClientRect().height === 36, 'Stable compact row dimensions');
									const label = row.querySelector('.playback-channel-name');
									check(label.scrollWidth <= label.clientWidth, 'Channel label fits');
									check(row.querySelector('.playback-channel-controls').getBoundingClientRect().right <= piano.getBoundingClientRect().left, 'Controls and keyboard do not overlap');
								}
								const piano = rows[0].querySelector('.playback-channel-piano');
								const right = piano.getBoundingClientRect().right - 1;
								const visibleKeys = [...piano.children].filter(key => key.getBoundingClientRect().right <= right).length;
								check(visibleKeys > previousVisibleKeys && (width !== 960 || visibleKeys === 88), 'Visible key count grows with width without shrinking keys');
								previousVisibleKeys = visibleKeys;
							}
							channels.style.width = '';
							const pcmKeyboard = rows[8].querySelector('.playback-channel-piano');
							check(pcmKeyboard.getAttribute('aria-disabled') === 'true' && Number(getComputedStyle(pcmKeyboard).opacity) < Number(getComputedStyle(rows[0].querySelector('.playback-channel-piano')).opacity), 'Only the ADPCM keyboard is inactive');
							check(getComputedStyle(rows[8].querySelector('.playback-channel-controls')).opacity === '1', 'ADPCM channel controls are not dimmed with the keyboard');
							const { createPlaybackControls } = await import(${JSON.stringify(panel.webview.asWebviewUri(vscode.Uri.joinPath(media, 'playbackControls.js')).toString())});
							const { createPlaybackTimeline } = await import(${JSON.stringify(panel.webview.asWebviewUri(vscode.Uri.joinPath(media, 'playbackTimeline.js')).toString())});
							const playbackFixture = document.getElementById('playback-controls').cloneNode(true);
							playbackFixture.hidden = false; playbackFixture.style.width = '300px';
							playbackFixture.querySelector('#playback-channels').replaceChildren(); document.body.append(playbackFixture);
							const timelineNavigations = [];
							const timeline = createPlaybackTimeline(playbackFixture.querySelector('#playback-timeline'),
								location => timelineNavigations.push(location));
							timeline.setDocument('untitled:Get-Started', 1);
							check(timeline.offset === 1, 'The Get Started song uses its one-beat offset');
							timeline.setDocument('file:///song-a.mml');
							check(timeline.offset === 0, 'Other MML documents keep the default beat offset');
							timeline.setOptions(3, 8, 1.5);
							timeline.setDocument('file:///song-b.mml');
							check(timeline.numerator === 4 && timeline.denominator === 4 && timeline.offset === 0, 'A new song starts with the default time signature and beat offset');
							timeline.setOptions(6, 8, -2); timeline.setDocument('file:///song-a.mml');
							check(timeline.numerator === 3 && timeline.denominator === 8 && timeline.offset === 1.5, 'Returning to a song restores its in-memory timeline settings');
							timeline.setDocument('file:///song-b.mml');
							check(timeline.numerator === 6 && timeline.denominator === 8 && timeline.offset === -2, 'Each song retains its own settings during this session');
							timeline.setEvents([{position:0,channel:0,kind:'tempo',tempo:216},
								{position:20,channel:0,kind:'note',start:4,end:7},
								{position:45,channel:1,kind:'note',start:13,end:15},
								{position:100,channel:0,kind:'clear'}], 'file:///song-b.mml', 1);
							const timelineScroll = playbackFixture.querySelector('.playback-timeline-scroll');
							const channelLabels = playbackFixture.querySelector('.playback-timeline-labels');
							const channelLabelsLeft = channelLabels.getBoundingClientRect().left;
							timeline.setCursor(5, 'file:///song-b.mml', 2);
							await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
							check(timelineScroll.scrollLeft === 0, 'Cursor positions from a stale document version are ignored');
							timeline.setCursor(5, 'file:///song-b.mml', 1);
							await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
							check(timelineScroll.scrollLeft > 0, 'The playback timeline scrolls to follow the editor cursor');
							check(Math.abs(timeline.position - 19.90656) < 0.001,
								'Editor cursor positions snap to the nearest beat using the current tempo and meter');
							const requestFrame = window.requestAnimationFrame;
							let redrawRequests = 0;
							window.requestAnimationFrame = callback => {
								redrawRequests++;
								return requestFrame.call(window, callback);
							};
							timeline.setCursor(6, 'file:///song-b.mml', 1);
							window.requestAnimationFrame = requestFrame;
							check(redrawRequests === 0, 'Moving the editor cursor within the same beat does not schedule a timeline redraw');
							const expectedBarStart = 38 * 0.49152 * 80;
							check(Math.abs(timelineScroll.scrollLeft - expectedBarStart) < 2, 'The cursor event maps to its measure boundary');
							check(channelLabels.children.length === 9 && channelLabels.getBoundingClientRect().left === channelLabelsLeft,
								'Channel labels remain fixed beside the horizontally scrolling timeline');
							const timelineCanvas = playbackFixture.querySelector('#playback-timeline canvas');
							timelineScroll.scrollLeft = 45 * 80;
							const canvasBounds = timelineCanvas.getBoundingClientRect();
							timelineCanvas.dispatchEvent(new MouseEvent('click', { bubbles:true,
								clientX:canvasBounds.left + 45 * 80, clientY:canvasBounds.top + 20 + 22 + 10 }));
							await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
							check(timelineNavigations.at(-1)?.sourceOffset === 13
								&& timelineNavigations.at(-1)?.document === 'file:///song-b.mml',
							'Clicking a channel row navigates to its source event');
							check(Math.abs(timeline.position - 44.97408) < 0.001,
								'Clicking a channel row snaps the playhead to the nearest beat');
							const channelBarStart = 89 * 0.49152 * 80;
							check(Math.abs(timelineScroll.scrollLeft - channelBarStart) < 2,
								'Clicking a channel row moves the playhead to that event measure');
							channelLabels.querySelector('[data-channel="0"]').dispatchEvent(new MouseEvent('click', { bubbles:true }));
							await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
							check(timelineNavigations.at(-1)?.sourceOffset === 4,
								'Clicking a fixed channel label navigates to that channel near the playhead');
							timelineScroll.scrollLeft = 45 * 80;
							const rulerBounds = timelineCanvas.getBoundingClientRect();
							timelineCanvas.dispatchEvent(new MouseEvent('click', { bubbles:true,
								clientX:rulerBounds.left + 45 * 80, clientY:rulerBounds.top + 10 }));
							await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
							check(timelineNavigations.at(-1)?.sourceOffset === 13,
								'Clicking the measure ruler navigates to the nearest source event');
							timelineScroll.scrollLeft = 50 * 80;
							const emptyChannelBounds = timelineCanvas.getBoundingClientRect();
							timelineCanvas.dispatchEvent(new MouseEvent('click', { bubbles:true,
								clientX:emptyChannelBounds.left + 50 * 80, clientY:emptyChannelBounds.top + 20 + 2 * 22 + 10 }));
							await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
							check(timelineScroll.scrollLeft > 0,
								'Clicking an empty channel still moves the playhead to the clicked measure');
							check(Math.abs(timeline.position - 49.88928) < 0.001,
								'Clicking an empty channel also snaps the playhead to the nearest beat');
							timeline.setCursor(undefined);
							timeline.setEvents([{position:0,channel:0,kind:'tempo',tempo:216},
								{position:20,channel:0,kind:'note',start:4,end:7},
								{position:100,channel:0,kind:'clear'}], 'file:///song-b.mml', 1);
							timeline.setPosition(0.1, true);
							await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
							check(timelineScroll.scrollLeft === 0, 'Playback position takes priority over a stale editor cursor');
							const followedScroll = timelineScroll.scrollLeft;
							timeline.setPosition(21, false);
							await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
							check(timelineScroll.scrollLeft === followedScroll, 'Paused or stopped playback leaves manual scrolling alone');
							check(timeline.position === 21, 'Playback clock positions remain exact and are not beat-quantized');
							timeline.resetPosition();
							await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
							check(timeline.position === 0 && timelineScroll.scrollLeft === 0,
								'Resetting a newly opened timeline starts at the beginning');
							const muteChanges = [];
							const playbackActions = [];
							const player = createPlaybackControls(playbackFixture, undefined, action => playbackActions.push(action),
								undefined, mask => muteChanges.push(mask));
							const muteButtons = playbackFixture.querySelectorAll('.playback-channel-mute');
							const soloButtons = playbackFixture.querySelectorAll('.playback-channel-solo');
							const pianos = playbackFixture.querySelectorAll('.playback-channel-piano');
							const active = channel => pianos[channel].querySelector('.is-active')?.dataset.note;
							const playing = { available:true, playing:true, position:0 };
							player.setMode('emulation'); player.render(playing);
							player.render({...playing,playing:false,paused:false}); player.play();
							check(playbackActions.at(-1) === 'play', 'Play shortcut starts playback when stopped');
							player.render(playing); player.play();
							check(playbackActions.at(-1) === 'pause', 'Play shortcut pauses active playback');
							player.render({...playing,playing:false,paused:true}); player.play();
							check(playbackActions.at(-1) === 'resume', 'Play shortcut resumes paused playback');
							player.playFromCursor();
							check(playbackActions.at(-1) === 'playFromCursor', 'Cursor shortcut starts from the editor cursor');
							player.render({...playing,playing:false,paused:false,awaitingGesture:true});
							check(playbackFixture.querySelector('[role="status"]').textContent === 'Click Playback to start audio',
								'Playback indicates when a user gesture is needed');
							player.render(playing);
							check([...muteButtons, ...soloButtons].every(button => !button.disabled), 'MUTE and SOLO are enabled for all nine channels');
							muteButtons[0].click(); muteButtons[7].click(); muteButtons[8].click();
							check(player.muted === 385 && muteChanges.join(',') === '1,129,385', 'FM1, FM8 and mixed ADPCM toggle independently');
							check(muteButtons[8].getAttribute('aria-pressed') === 'true' && muteButtons[8].closest('.playback-channel').classList.contains('is-muted'), 'Mute selection is accessible and visible');
							soloButtons[0].click(); check(player.soloed === 1 && player.outputMuted === 510 && muteChanges.at(-1) === 510, 'FM1 solo silences all other channels');
							check(soloButtons[0].getAttribute('aria-pressed') === 'true' && !soloButtons[0].closest('.playback-channel').classList.contains('is-muted') && muteButtons[0].getAttribute('aria-pressed') === 'true', 'SOLO overrides mute output without changing the saved MUTE selection');
							check(getComputedStyle(soloButtons[0]).backgroundColor === getComputedStyle(muteButtons[0]).backgroundColor, 'SOLO selection uses the existing MUTE highlight');
							soloButtons[7].click(); soloButtons[8].click();
							check(player.soloed === 385 && player.outputMuted === 126 && muteChanges.at(-1) === 126 && player.muted === 385, 'Multiple FM and ADPCM channels can be soloed together');
							muteButtons[7].click(); check(player.muted === 257 && player.outputMuted === 126, 'Editing MUTE during SOLO updates only the saved mute selection'); muteButtons[7].click();
							soloButtons[0].click(); soloButtons[7].click(); check(player.soloed === 256 && player.outputMuted === 255, 'ADPCM-only SOLO silences every FM channel');
							soloButtons[8].click(); check(player.soloed === 0 && player.outputMuted === 385 && muteChanges.at(-1) === 385, 'Releasing the last SOLO restores the original MUTE mask');
							player.enqueueKeys([{position:0.1,channel:0,note:60},{position:0.1,channel:7,note:72},{position:0.15,channel:0,note:61},{position:0.2,channel:0,note:null}]);
							check(!active(0), 'Prefetched keys do not light before playback reaches them');
							player.setPosition(0.1); check(active(0) === '60' && active(7) === '72', 'FM channels light independently');
							const pressed = pianos[0].querySelector('.is-active').getBoundingClientRect();
							const visible = pianos[0].getBoundingClientRect();
							check(pressed.left >= visible.left + 1 && pressed.right <= visible.right - 1, 'Active key is revealed in narrow panels without shrinking');
							player.render({...playing,playing:false,paused:true}); player.setPosition(0.2);
							check(active(0) === '60', 'Pause freezes key position');
							soloButtons[7].click(); check(player.outputMuted === 383 && !soloButtons[7].disabled && active(0) === '60', 'Paused playback allows SOLO without altering keyboard activity');
							player.render(playing); player.setPosition(0.15);
							check(active(0) === '61' && pianos[0].querySelectorAll('.is-active').length === 1, 'Tone change moves to the black key without leaving a stale key');
							player.setPosition(0.2); check(!active(0) && active(7) === '72', 'Key off only clears its own channel');
							player.render({...playing,playing:false}); check(!active(7), 'Stop clears every FM key');
							check(player.muted === 385, 'Stopping preserves the selected mute mask');
							check(player.soloed === 128 && player.outputMuted === 383, 'Stopping preserves SOLO selections for restart');
							player.enqueueKeys([{position:0,channel:0,note:60}]); check(!active(0), 'Events received after stop are ignored');
							player.setMode('nanodrive8'); player.setNanoDriveAvailable(true); player.render(playing);
							player.render({...playing,busy:true}); check([...muteButtons].every(button => !button.disabled), 'Hardware playback allows live mute despite its keyboard lock');
							check(player.soloed === 128 && !soloButtons[7].disabled, 'Output changes retain SOLO and hardware playback allows live SOLO');
							soloButtons[7].click(); check(player.outputMuted === 385, 'Hardware SOLO release restores the saved mute mask');
							muteButtons[7].click(); check(player.muted === 257, 'Output changes retain mute choices');
							player.enqueueKeys([{position:0.1,channel:0,note:67}]); player.render({...playing,position:0.1});
							check(active(0) === '67', 'NanoDrive8 key clock follows hardware position');
							player.render({...playing,playing:false,loading:true}); check(!active(0), 'A new playback clears stale keys');
							check([...muteButtons, ...soloButtons].every(button => button.disabled), 'Preparing playback blocks MUTE and SOLO changes');
							const beforeDisabledSolo = muteChanges.length; soloButtons[0].click(); check(muteChanges.length === beforeDisabledSolo, 'Disabled SOLO cannot emit output changes');
							player.setMuted(511); check(player.muted === 511 && [...muteButtons].every(button => button.getAttribute('aria-pressed') === 'true'), 'Saved mute state restores all nine channels');
							player.setMuted(512); check(player.muted === 0, 'Invalid saved masks are discarded');
							player.setSoloed(511); check(player.soloed === 511 && player.outputMuted === 0 && [...soloButtons].every(button => button.getAttribute('aria-pressed') === 'true'), 'Saved SOLO restores all nine selections');
							player.setSoloed(512); check(player.soloed === 0 && player.outputMuted === 0, 'Invalid saved SOLO masks are discarded');
							player.render(null); timeline.dispose(); playbackFixture.remove();
							for (const asset of ['volume-x.svg', 'headphones.svg']) {
								await new Promise((resolve, reject) => {
									const image = new Image(); image.onload = resolve; image.onerror = () => reject(new Error('Missing icon: ' + asset));
									image.src = new URL(asset, ${JSON.stringify(panel.webview.asWebviewUri(vscode.Uri.joinPath(media, 'voice.css')).toString())}).href;
								});
							}
							document.getElementById('voice-tab').click();
							await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
							const mode = document.querySelector('.keyboard-output select');
							const button = document.querySelector('.keyboard-output .output-connection');
							const reset = document.getElementById('keyboard-reset');
							const sustainPedal = document.getElementById('keyboard-sustain');
							check(reset.disabled && reset.nextElementSibling === button, 'Reset is disabled before connection and sits to its left');
							const key = document.querySelector('#keyboard [data-midi-note="69"]');
							if (!key) { requestAnimationFrame(run); return; }
							const { createKeyboardControls } = await import(${JSON.stringify(panel.webview.asWebviewUri(vscode.Uri.joinPath(media, 'keyboardControls.js')).toString())});
							const fixture = document.getElementById('keyboard').cloneNode(true);
							const restored = createKeyboardControls(fixture);
							const defaultMml = fixture.querySelector('#voice-test-mml').defaultValue;
							for (const saved of [undefined, '', '   ', 't120 o4 l8 cdefgab>c4', 'MH0,200,64,0,5,0,1', ' MH0,200,64,0,5,0,1 ']) {
								restored.setTestMml(saved); check(restored.testMml === defaultMml, 'Missing, empty and legacy defaults use Chip State MML default');
							}
							restored.setTestMml('MH1,128,32,0,4,0,1'); check(restored.testMml === 'MH1,128,32,0,4,0,1', 'Custom saved MML is preserved');
							mode.value = 'nanodrive8'; mode.dispatchEvent(new Event('change'));
							check(button.disabled && !mode.disabled, 'Settings connection required');
							send({ type: 'playback', id: 0, available: true, document: 'file:///test.mml', source: 'test.mml', playing: false, paused: false, loading: false });
							const playbackMode = document.getElementById('playback-mode');
							const play = document.getElementById('playback-play');
							const cursor = document.getElementById('playback-cursor');
							const volume = document.getElementById('playback-volume');
							const serial = { type: 'serialSettings', folder: 'test', connection: '/dev/test', ports: [{ path: '/dev/test' }], connected: true, firmware: '1.0b8', model: 'NanoDrive 8' };
							check(sustainPedal.disabled, 'Sustain pedal is disabled before keyboard output connects');
							send(serial); check(!button.disabled, 'Settings connection must enable output');
							check(playbackMode.value === 'nanodrive8' && !play.disabled && cursor.disabled && !volume.disabled, 'NanoDrive Playback auto-selection with output volume');
							volume.focus();
							check(getComputedStyle(volume).outlineStyle === 'none', 'Playback volume focus does not draw an outer frame');
							volume.blur();
							volume.value = '50'; volume.dispatchEvent(new Event('input'));
							check(messages.at(-1).type === 'playbackVolume' && messages.at(-1).mode === 'nanodrive8' && messages.at(-1).volume === .5, 'Hardware volume routes to the output');
							check(api.getState().playbackVolume === 50, 'Hardware volume is saved');
							rows[0].querySelector('.playback-channel-mute').click(); rows[8].querySelector('.playback-channel-mute').click();
							check(messages.at(-1).type === 'playbackMute' && messages.at(-1).mode === 'nanodrive8' && messages.at(-1).id === 0 && messages.at(-1).muted === 257, 'Mute routes to the selected hardware playback');
							check(api.getState().playbackMuted === 257, 'Channel mute selections are saved');
							rows[7].querySelector('.playback-channel-solo').click();
							check(messages.at(-1).type === 'playbackMute' && messages.at(-1).mode === 'nanodrive8' && messages.at(-1).muted === 383, 'SOLO routes the effective mask through the existing hardware mute path');
							check(api.getState().playbackSoloed === 128 && api.getState().playbackMuted === 257, 'SOLO is saved separately from MUTE');
							rows[8].querySelector('.playback-channel-solo').click(); check(messages.at(-1).muted === 127, 'Hardware SOLO includes mixed ADPCM');
							rows[7].querySelector('.playback-channel-solo').click(); rows[8].querySelector('.playback-channel-solo').click();
							check(messages.at(-1).muted === 257 && api.getState().playbackSoloed === 0, 'Releasing hardware SOLO restores saved MUTE');
							button.click();
							const request = messages.find(message => message.type === 'setOutputConnection');
							check(request?.mode === 'nanodrive8' && request.connected && button.disabled && mode.disabled, 'Keyboard connect request and busy state');
							send({ type: 'outputConnection', target: 'keyboard', id: request.id, mode: 'nanodrive8', connected: true, connecting: false });
							check(key.getAttribute('aria-disabled') === 'false' && button.getAttribute('aria-pressed') === 'true', 'Connected keyboard');
							check(!sustainPedal.disabled && sustainPedal.getAttribute('aria-pressed') === 'false', 'Connected sustain pedal starts released');
							sustainPedal.click();
							check(sustainPedal.getAttribute('aria-pressed') === 'true'
								&& messages.at(-1).type === 'keyboardSustain' && messages.at(-1).active === true,
							'Sustain pedal press is visible and routed');
							send({ type: 'sustainState', active: true });
							check(sustainPedal.title === 'Sustain pedal (on)', 'Sustain pedal displays its pressed state');
							sustainPedal.click();
							check(sustainPedal.getAttribute('aria-pressed') === 'false'
								&& messages.at(-1).type === 'keyboardSustain' && messages.at(-1).active === false,
							'Sustain pedal release is visible and routed');
							check(!reset.disabled, 'Connected sound chip can be reset');
							const keyboardBody = document.querySelector('.p-keyboard__body');
							const mmlInput = document.getElementById('voice-test-mml');
							const stableControls = [keyboardBody, mmlInput, reset, button];
							const opacities = stableControls.map(control => getComputedStyle(control).opacity);
							const resetWidth = reset.getBoundingClientRect().width;
							const normalMotion = window.matchMedia;
							window.matchMedia = () => ({ matches: false });
							reset.click();
							window.matchMedia = normalMotion;
							const resetRing = reset.getAnimations({ subtree: true }).find(animation => animation.id === 'chip-action-ring');
							const resetTurn = reset.getAnimations({ subtree: true }).find(animation => animation.id === 'chip-action-turn');
							check(resetRing && resetRing.effect.getTiming().duration === 600 && resetTurn, 'Reset gives a visible ring and icon turn');
							resetRing.pause(); resetRing.currentTime = 150; resetTurn.pause(); resetTurn.currentTime = 150;
							check(getComputedStyle(reset).boxShadow !== 'none' && getComputedStyle(reset, '::before').transform !== 'none', 'Reset feedback renders on button and icon');
							check(reset.getBoundingClientRect().width === resetWidth && reset.getAttribute('aria-busy') === 'true', 'Reset feedback preserves size and announces busy state');
							check(messages.at(-1).type === 'resetOutput' && messages.at(-1).id === request.id && reset.disabled && button.disabled && key.getAttribute('aria-disabled') === 'true', 'Reset routes to the connected chip and locks controls');
							check(mmlInput.disabled && document.getElementById('voice-test-play').disabled, 'Reset locks MML submission');
							check(stableControls.every((control, index) => getComputedStyle(control).opacity === opacities[index]), 'Reset keeps control opacity stable');
							const blocked = messages.length;
							key.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
							key.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter' }));
							mmlInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', cancelable: true }));
							check(messages.length === blocked, 'Reset blocks notes and MML even with unchanged control appearance');
							send({ type: 'voiceTest', id: request.id, playing: false });
							send({ type: 'outputConnection', target: 'keyboard', id: request.id, mode: 'nanodrive8', connected: false, connecting: true });
							check(key.getAttribute('aria-disabled') === 'true' && button.getAttribute('aria-pressed') === 'true' && button.disabled, 'Intermediate reset notifications keep connection display and input lock');
							check(stableControls.every((control, index) => getComputedStyle(control).opacity === opacities[index]), 'Intermediate reset notifications do not dim controls');
							send({ type: 'outputReset', id: request.id, connected: true });
							check(!reset.disabled && !button.disabled && key.getAttribute('aria-disabled') === 'false', 'Reset preserves the keyboard connection');
							check(!mmlInput.disabled && stableControls.every((control, index) => getComputedStyle(control).opacity === opacities[index]), 'Reset completion keeps control opacity stable');
							check(reset.getAttribute('aria-busy') === 'false' && reset.getAnimations({ subtree: true }).includes(resetRing), 'Quick reset retains acknowledgement after completion');
							resetRing.finish(); resetTurn.finish();
							const wheel = document.getElementById('keyboard-pitch-bend');
							const firstKey = document.querySelector('#keyboard [data-midi-note]');
							check(!wheel.disabled && wheel.getBoundingClientRect().right <= firstKey.getBoundingClientRect().left, 'Pitch wheel must be enabled to the left of the keys');
							check(sustainPedal.getBoundingClientRect().bottom <= wheel.getBoundingClientRect().top,
								'Sustain pedal occupies the space above the pitch wheel');
							const chipState = document.querySelector('#keyboard .voice-test');
							check(chipState.closest('.p-keyboard__main') && chipState.getBoundingClientRect().bottom <= firstKey.getBoundingClientRect().top,
								'Chip State MML sits above the piano rather than above the pitch wheel');
							wheel.focus();
							check(getComputedStyle(wheel).outlineStyle === 'none', 'Wheel must not show a focus outline');
							const beforeMidiBend = messages.length;
							send({ type: 'pitchBend', value: 10240 });
							check(wheel.value === '10240' && wheel.getAttribute('aria-valuetext') !== '0.00 semitones', 'MIDI bend must update the wheel');
							wheel.dispatchEvent(new Event('blur'));
							window.dispatchEvent(new Event('blur'));
							check(wheel.value === '10240' && messages.length === beforeMidiBend, 'MIDI display must not echo or reset on blur');
							wheel.value = '0'; wheel.dispatchEvent(new Event('input'));
							check(messages.at(-1).event === 'pitchBend' && messages.at(-1).value === 0 && messages.at(-1).id === request.id, 'Wheel must send pitch bend');
							wheel.dispatchEvent(new PointerEvent('pointerup'));
							check(wheel.value === '8192' && messages.at(-1).value === 8192, 'Wheel must spring to center');
							wheel.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp' }));
							check(Number(wheel.value) > 8192, 'Wheel keyboard control');
							wheel.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowUp' }));
							check(wheel.value === '8192', 'Wheel keyboard release must center');
							for (const release of ['pointercancel', 'blur']) {
								wheel.value = '16383'; wheel.dispatchEvent(new Event('input'));
								wheel.dispatchEvent(new Event(release));
								check(wheel.value === '8192', 'Wheel must center on ' + release);
							}
							key.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
							key.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter' }));
							check(messages.some(message => message.type === 'emulationNote' && message.event === 'noteOn' && message.note === 69 && message.id === request.id), 'Key-on routing');
							check(messages.some(message => message.type === 'emulationNote' && message.event === 'noteOff' && message.note === 69), 'Key-off routing');
							const testInput = document.getElementById('voice-test-mml');
							check(testInput.value === 'MH0,200,64,0,5,0,1 ; PMS LFO', 'Chip State MML default');
							check(document.querySelector('label[for="voice-test-mml"]').textContent === 'Chip State MML', 'Chip State MML label');
							const testPlay = document.getElementById('voice-test-play');
							const selectionPlay = document.getElementById('voice-test-selection');
							check(selectionPlay.disabled && document.querySelector('.voice-test').lastElementChild === testPlay,
								'Editor selection play precedes Chip State MML playback and starts disabled');
							check(getComputedStyle(selectionPlay, '::before').maskImage.includes('selection-play.svg'),
								'Selection playback uses a distinct selection-and-play icon');
							check(getComputedStyle(selectionPlay, '::before').width === '14px',
								'Selection playback uses its compact SVG without resizing the button icon');
							check(testPlay.disabled && !document.getElementById('voice-test-stop'), 'One voice test toggle requires a selected voice');
							const beforeVoice = messages.length;
							testInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
							check(messages.length === beforeVoice, 'Enter cannot send without a selected voice');
							send({ type: 'voice', source: 'test.mml', voice: { number: 1, algorithm: 7, feedback: 0, operatorMask: 15,
								operators: Array.from({ length: 4 }, () => ({ ar:31, d1r:0, d2r:0, rr:15, d1l:0, tl:32, ks:0, mul:1, dt1:0, dt2:0, ame:1 })) } });
							testInput.value = 't120 y24,128 o4 c4'; testInput.dispatchEvent(new Event('input'));
							check(!testPlay.disabled && api.getState().voiceTestMml === testInput.value, 'MML test input is persisted');
							const selectedMml = 't120 y24,128\\no4 c4';
							send({ type: 'editorSelection', mml: selectedMml, tempo: 't144', length: 'l8', octave: 5,
								volume: ['v15', ')'], gate: '@q128', pan: 'p0' });
							check(!selectionPlay.disabled, 'Non-empty editor selection enables the selection button');
							await new Promise(resolve => setTimeout(resolve, 300));
							const selectionColor = getComputedStyle(selectionPlay).backgroundColor;
							const playbackColor = getComputedStyle(document.getElementById('playback-play')).backgroundColor;
							check(selectionPlay.matches('.voice-test .transport-play'), 'Selection button has the active transport selector');
							check(selectionColor === playbackColor, 'Selection button uses the Playback accent');
							const testInputBeforeSelection = testInput.value;
							selectionPlay.click();
							check(messages.at(-1).type === 'voiceTestAction' && messages.at(-1).action === 'playSelection'
								&& messages.at(-1).mml === selectedMml && messages.at(-1).tempo === 't144'
								&& messages.at(-1).length === 'l8' && messages.at(-1).octave === 5
								&& JSON.stringify(messages.at(-1).volume) === JSON.stringify(['v15', ')'])
								&& messages.at(-1).gate === '@q128' && messages.at(-1).pan === 'p0'
								&& testInput.value === testInputBeforeSelection,
							'Selection playback sends MML and inherited state without changing Chip State MML');
							send({ type: 'voiceTest', id: request.id, playing: false, error: true });
							check(!selectionPlay.classList.contains('is-error') && !testPlay.classList.contains('is-error')
								&& selectionPlay.title === 'MML error' && selectionPlay.getAttribute('aria-invalid') === 'true'
								&& testInput.getAttribute('aria-invalid') === 'false', 'Selection errors do not turn the playback button red');
							send({ type: 'voiceTest', id: request.id, playing: false });
							send({ type: 'editorSelection', mml: '', tooLong: true });
							check(selectionPlay.disabled && selectionPlay.title.includes('too long'), 'Oversized editor selections cannot be submitted');
							send({ type: 'editorSelection', mml: selectedMml });
							check(getComputedStyle(testPlay).backgroundColor === getComputedStyle(document.getElementById('playback-play')).backgroundColor,
								'Chip State MML uses the Playback accent color');
							check(testPlay.getBoundingClientRect().width === 28 && testPlay.getBoundingClientRect().height === 28, 'Compact voice test toggle');
							check(document.querySelector('.voice-test').closest('.p-keyboard__main')
								&& testInput.getBoundingClientRect().bottom <= document.querySelector('.p-keyboard__wrapper').getBoundingClientRect().top,
							'Chip State MML sits above the keyboard, beside the pitch wheel');
							const beforeEnter = messages.length;
							for (const options of [{ isComposing: true }, { keyCode: 229 }, { repeat: true }]) {
								testInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...options }));
							}
							check(messages.length === beforeEnter, 'IME confirmation and repeated Enter do not send');
							const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
							testInput.dispatchEvent(enter); check(enter.defaultPrevented, 'Enter is handled by Chip State MML');
							const playRing = testPlay.getAnimations().find(animation => animation.id === 'chip-action-ring');
							check(playRing && playRing.effect.getTiming().duration === 600, 'Enter gives the same MML send feedback as clicking');
							playRing.pause(); playRing.currentTime = 150;
							check(getComputedStyle(testPlay).boxShadow !== 'none' && testPlay.getBoundingClientRect().width === 28, 'MML feedback is visible without changing button size');
							check(messages.at(-1).type === 'voiceTestAction' && messages.at(-1).action === 'play' && messages.at(-1).mml === testInput.value && messages.at(-1).id === request.id, 'Voice test routes to Keyboard Output');
							check(!testPlay.disabled && testPlay.classList.contains('transport-stop') && testPlay.getAttribute('aria-pressed') === 'true' && testInput.disabled && key.getAttribute('aria-disabled') === 'true', 'Voice test toggle stops while keys are locked');
							check(getComputedStyle(reset).backgroundColor === getComputedStyle(testPlay).backgroundColor
								&& getComputedStyle(reset).color === getComputedStyle(testPlay).color, 'Reset button matches the Chip State MML accent while the test is playing');
							check(stableControls.every((control, index) => getComputedStyle(control).opacity === opacities[index]), 'MML sending keeps control opacity stable');
							const sent = messages.length;
							testInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
							check(messages.length === sent, 'Enter cannot restart or stop while playing');
							testPlay.click(); check(messages.at(-1).action === 'stop', 'Voice test Stop toggle');
							const stopFeedback = testPlay.getAnimations().filter(animation => animation.id === 'chip-action-ring');
							check(stopFeedback.length === 1 && !stopFeedback.includes(playRing), 'Repeated actions replace feedback instead of stacking it');
							check(testInput.disabled && key.getAttribute('aria-disabled') === 'true', 'Stop keeps the input lock until completion');
							send({ type: 'voiceTest', id: request.id, playing: false });
							check(!testPlay.disabled && testPlay.classList.contains('transport-play') && !testInput.disabled && key.getAttribute('aria-disabled') === 'false', 'Voice test end restores the keyboard');
							check(document.getElementById('keyboard').classList.contains('is-voice-test-pending-reset')
								&& getComputedStyle(reset).backgroundColor === getComputedStyle(testPlay).backgroundColor, 'Chip State MML accent remains after playback ends until reset');
							const playOpacity = getComputedStyle(testPlay).opacity;
							const matchMedia = window.matchMedia;
							window.matchMedia = () => ({ matches: true });
							reset.click();
							window.matchMedia = matchMedia;
							const reducedFeedback = reset.getAnimations({ subtree: true });
							check(reducedFeedback.some(animation => animation.id === 'chip-action-ring') && !reducedFeedback.some(animation => animation.id === 'chip-action-turn'), 'Reduced motion keeps acknowledgement without rotation');
							check(testPlay.disabled && getComputedStyle(testPlay).opacity === playOpacity, 'Reset locks an available MML toggle without dimming it');
							send({ type: 'outputReset', id: request.id, connected: false });
							check(reset.disabled && !button.disabled && !testInput.disabled && testPlay.disabled && key.getAttribute('aria-disabled') === 'true', 'Failed reset releases the temporary lock and leaves output disconnected');
							check(document.getElementById('keyboard').classList.contains('is-voice-test-pending-reset'), 'Failed reset keeps the Chip State MML reset indicator');
							check(getComputedStyle(keyboardBody).opacity === '0.42' && button.getAttribute('aria-pressed') === 'false', 'Failed reset shows the actual disconnected state');
							send({ type: 'outputConnection', target: 'keyboard', id: request.id, mode: 'nanodrive8', connected: true, connecting: false });
							check(!testPlay.disabled && key.getAttribute('aria-disabled') === 'false', 'Connection recovery restores controls after reset failure');
							reset.click();
							check(messages.at(-1).type === 'resetOutput', 'Reset can be retried after reconnection');
							send({ type: 'outputReset', id: request.id, connected: true });
							check(!document.getElementById('keyboard').classList.contains('is-voice-test-pending-reset'), 'Successful reset clears the Chip State MML reset indicator');
							send({ type: 'voiceTest', id: request.id, playing: false, error: true });
							check(testPlay.classList.contains('is-error') && !selectionPlay.classList.contains('is-error')
								&& testPlay.title === 'MML error' && testInput.getAttribute('aria-invalid') === 'true'
								&& selectionPlay.getAttribute('aria-invalid') === 'false', 'Chip State MML error is shown only on its own button');
							const errorColor = document.createElement('span'); errorColor.style.color = 'var(--vscode-errorForeground, #f48771)'; document.body.append(errorColor);
							check(getComputedStyle(testPlay).color === getComputedStyle(errorColor).color, 'MML error uses the theme error color'); errorColor.remove();
							testInput.dispatchEvent(new Event('input')); check(!testPlay.classList.contains('is-error'), 'Editing clears MML error color');
							button.click(); check(messages.at(-1).type === 'setOutputConnection' && !messages.at(-1).connected, 'Keyboard disconnect');
							send({ type: 'outputConnection', target: 'keyboard', id: request.id, mode: 'nanodrive8', connected: false, connecting: false });
							check(!button.disabled && reset.disabled && key.getAttribute('aria-disabled') === 'true', 'Settings remains connected, sound reset requires Keyboard Output');
							const disconnected = messages.length;
							testInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
							check(messages.length === disconnected, 'Enter cannot send while disconnected');
							check(wheel.disabled && wheel.value === '8192', 'Disconnected wheel must be disabled and centered');
							document.getElementById('playback-tab').click();
							const stop = document.getElementById('playback-stop');
							stop.style.transition = 'none';
							play.style.transition = 'none';
							const inactiveStopBackground = getComputedStyle(stop).backgroundColor;
							const playBounds = play.getBoundingClientRect();
							const stopBounds = stop.getBoundingClientRect();
							check(stopBounds.width === playBounds.width && stopBounds.height === playBounds.height && stopBounds.width === 44, 'Stop must match the Play button size');
							check(stop.disabled, 'Stop must be disabled while stopped');
							rows[7].querySelector('.playback-channel-solo').click();
							play.click();
							const playbackRequest = messages.find(message => message.type === 'playbackAction' && message.action === 'play');
							check(playbackRequest?.mode === 'nanodrive8' && !playbackRequest.sampleRate, 'Binary hardware playback without browser PCM');
							check(playbackRequest.volume === .5, 'Hardware playback starts with the saved volume');
							check(playbackRequest.muted === 383 && api.getState().playbackMuted === 257 && api.getState().playbackSoloed === 128, 'Playback starts with the effective SOLO mask while preserving MUTE');
							send({ type: 'nanoDrivePlayback', busy: true }); check(button.disabled, 'Keyboard connection locked by Playback');
							send({ type: 'playback', id: playbackRequest.id, mode: 'nanodrive8', available: true, document: 'file:///test.mml', playing: true, paused: false, loading: false, busy: true, position: 12.34 });
							check(play.disabled && play.title === 'Play' && cursor.disabled && !volume.disabled, 'Hardware playback cannot pause or seek but can change output volume');
							check(!stop.disabled, 'Hardware Stop is enabled');
							rows[8].querySelector('.playback-channel-solo').click();
							check(messages.at(-1).type === 'playbackMute' && messages.at(-1).id === playbackRequest.id && messages.at(-1).muted === 127, 'Live hardware SOLO uses the current playback id');
							rows[7].querySelector('.playback-channel-solo').click(); check(messages.at(-1).muted === 255, 'Live ADPCM-only SOLO mutes all FM channels');
							check(getComputedStyle(stop).backgroundColor !== inactiveStopBackground && getComputedStyle(stop).backgroundColor === getComputedStyle(play).backgroundColor, 'Enabled Stop must use the active button color');
							stop.click();
							check(messages.at(-1).type === 'playbackAction' && messages.at(-1).action === 'stop', 'Hardware Stop request');
							check(messages.at(-1).position === 12.34, 'Stop preserves the timeline playhead position');
							send({ type: 'nanoDrivePlayback', busy: false }); check(!button.disabled, 'Keyboard unlock after hardware cleanup');
							send({ type: 'playback', id: playbackRequest.id, mode: 'nanodrive8', available: true, document: 'file:///test.mml', playing: false, paused: false, loading: false, busy: false });
							check(stop.disabled && getComputedStyle(stop).backgroundColor === inactiveStopBackground, 'Stopped button must return to the inactive color');
							check(api.getState().playbackSoloed === 256 && rows[8].querySelector('.playback-channel-solo').getAttribute('aria-pressed') === 'true', 'Stop retains ADPCM SOLO for the next playback');
							playbackMode.value = 'emulation'; playbackMode.dispatchEvent(new Event('change')); send(serial);
							check(playbackMode.value === 'emulation', 'Settings updates preserve manually selected Playback mode');
							rows[8].querySelector('.playback-channel-solo').click();
							check(messages.at(-1).type === 'playbackMute' && messages.at(-1).mode === 'emulation' && messages.at(-1).muted === 257, 'Emulation SOLO release restores the original MUTE mask');
							rows[0].querySelector('.playback-channel-solo').click();
							check(messages.at(-1).mode === 'emulation' && messages.at(-1).muted === 510, 'Emulation SOLO uses the same effective output mask');
							send({ ...serial, connected: false }); check(button.disabled && !mode.disabled, 'Port loss disables output');
							check(audioContexts === 0, 'NanoDrive8 must not initialize AudioContext');
							send({ type: 'playback', id: playbackRequest.id, mode: 'emulation', available: true, document: 'file:///test.mml',
								playing: false, paused: false, loading: false });
							send({ type: 'playbackShortcut', action: 'play' });
							await Promise.resolve();
							check(audioContexts === 0 && document.getElementById('playback-message').textContent === 'Click Playback to start audio',
								'A playback shortcut waits for a Webview user gesture instead of silently failing');
							allowPlaybackAudio = true; userActivated = true;
							document.getElementById('playback-tab').click();
							await new Promise(resolve => setTimeout(resolve, 0));
							check(messages.some(message => message.type === 'playbackAction' && message.action === 'play' && message.mode === 'emulation'),
								'The queued playback shortcut starts after a user gesture in Playback');
							api.postMessage({ type: 'nanodriveResult' });
						} catch (error) { api.postMessage({ type: 'nanodriveFailure', error: String(error) }); } };
						run();
					});
				</script></head>`);
			await result;
		} finally { listener?.dispose(); panel.dispose(); }
	});

	test('NanoDrive8 Settings Webview toggles connect and disconnect with firmware and busy states', async function () {
		this.timeout(15000);
		const extension = vscode.extensions.all.find(extension => extension.packageJSON.name === 'mmlx-lsp');
		assert.ok(extension);
		const media = vscode.Uri.joinPath(extension.extensionUri, 'assets', 'webview');
		const icons = vscode.Uri.joinPath(extension.extensionUri, 'assets', 'icon');
		const panel = vscode.window.createWebviewPanel('nanodrive-settings-test', 'NanoDrive8 Settings test', vscode.ViewColumn.Active,
			{ enableScripts: true, localResourceRoots: [media, icons] });
		const nonce = randomUUID();
		try {
			const result = new Promise<{ error?: string }>((resolve, reject) => {
				const subscription = panel.webview.onDidReceiveMessage(message => {
					clearTimeout(timer); subscription.dispose(); resolve(message);
				});
				const timer = setTimeout(() => { subscription.dispose(); reject(new Error('NanoDrive8 Webview timed out')); }, 10000);
			});
			const template = new TextDecoder().decode(await vscode.workspace.fs.readFile(vscode.Uri.joinPath(media, 'voice.html')));
			const module = panel.webview.asWebviewUri(vscode.Uri.joinPath(media, 'settingsControls.js'));
			panel.webview.html = template.replaceAll('{{cspSource}}', panel.webview.cspSource).replaceAll('{{nonce}}', nonce)
				.replaceAll('{{iconUri}}', panel.webview.asWebviewUri(vscode.Uri.joinPath(icons, 'mmlx.png')).toString())
				.replaceAll('{{styleUri}}', panel.webview.asWebviewUri(vscode.Uri.joinPath(media, 'voice.css')).toString())
				.replaceAll('{{scriptUri}}', module.toString())
				.replace('</body>', `<script type="module" nonce="${nonce}">
					import { createSettingsControls } from '${module}';
					const api = acquireVsCodeApi();
					try {
						for (const section of document.querySelectorAll('[role="tabpanel"]')) section.hidden = section.id !== 'settings-controls';
						const messages = [];
						const controls = createSettingsControls(document.querySelector('main'), message => messages.push(message));
						const button = document.getElementById('connect-serial');
						const select = document.getElementById('serial-connection');
						const native = document.getElementById('serial-windows-native');
						const nativeLabelElement = native.closest('label');
						const platform = document.getElementById('serial-native-platform');
						const assert = (condition, message) => { if (!condition) throw new Error(message); };
						assert(nativeLabelElement.querySelector('span').textContent === 'NanoDrive8 native engine', 'Native engine label must identify NanoDrive8');
						assert(nativeLabelElement.previousElementSibling.contains(select), 'Native engine must follow NanoDrive8 serial controls');
						assert(nativeLabelElement.nextElementSibling.contains(document.getElementById('midi-connection')), 'Native engine must precede MIDI-IN');
						const mcpConnection = document.getElementById('mcp-connection');
						const mcpConnect = document.getElementById('connect-mcp');
						assert(document.getElementById('midi-connection').closest('.build-field').nextElementSibling.contains(mcpConnection), 'MCP Server must follow MIDI-IN');
						assert(mcpConnection.options.length === 1 && mcpConnection.options[0].textContent === 'mmlx MCP (experimental)', 'MCP Server must have one experimental mmlx MCP option');
						assert(mcpConnection.parentElement.contains(mcpConnect), 'MCP connection button must be next to its selector');
						assert(!document.getElementById('mcp-settings-description'), 'MCP explanatory copy must be absent');
						assert(platform.textContent === 'Windows: try if buffer underruns occur' && native.getAttribute('aria-describedby') === platform.id, 'Native engine must describe when to try it');
						const base = { type: 'serialSettings', folder: 'test', connection: '/dev/test', ports: [{ path: '/dev/test' }], editable: true, canConnect: true };
						controls.render(base);
						assert(native.disabled && !native.checked, 'Native must default off and require Windows x64');
						assert(!button.disabled && !select.disabled, 'Available port must enable connection');
						button.click();
						assert(messages[0].type === 'setSerialConnection' && messages[0].connected === true, 'Connect click');
						controls.render({ ...base, connecting: true, phase: 'Checking connection' });
						assert(button.disabled && select.disabled && button.title === 'Connecting NanoDrive8', 'Probe state');
						controls.render({ ...base, connected: true, model: 'NanoDrive 8', firmware: '1.0b8' });
						assert(!button.disabled && select.disabled && button.getAttribute('aria-pressed') === 'true', 'Connected state');
						assert(button.title === 'Disconnect NanoDrive8', 'Device identity');
						button.click(); assert(messages[1].connected === false, 'Disconnect click');
						controls.render({ ...base, closing: true, phase: 'Disconnecting' });
						assert(button.disabled && select.disabled, 'Closing state');
						controls.render({ ...base, canConnect: false, error: 'Unsupported firmware' });
						assert(button.disabled, 'Errors must not alter connection controls');
						controls.render({ ...base, nativeAvailable: true });
						native.click();
						assert(messages.at(-1).type === 'updateSerialNative' && messages.at(-1).value === true && native.disabled, 'Native selection saves and locks while saving');
						controls.render({ ...base, nativeAvailable: true, windowsNative: true, connected: true });
						assert(native.checked && native.disabled, 'Native cannot change while connected');
						for (const width of [120, 320, 640]) {
							const root = document.getElementById('settings-controls');
							root.style.width = width + 'px';
							controls.render({ type: 'buildSettings', folder: 'test', editable: true, saving: false,
								mcpEnabled: false, mcpSupported: true, values: {} });
							const mcpWidth = mcpConnection.getBoundingClientRect().width;
							const serialWidth = select.getBoundingClientRect().width;
							const gap = parseFloat(getComputedStyle(mcpConnection.parentElement).columnGap);
							const serialConnectLeft = document.getElementById('connect-serial').getBoundingClientRect().left;
							const mcpConnectLeft = mcpConnect.getBoundingClientRect().left;
							assert(mcpWidth > serialWidth && Math.abs(mcpConnection.getBoundingClientRect().right
								- mcpConnectLeft + gap) < 0.5,
							'MCP dropdown must extend into the refresh slot while keeping a gap before the button at ' + width);
							assert(Math.abs(mcpConnectLeft - serialConnectLeft) < 0.5,
								'MCP connect button position must match serial at ' + width);
							const labels = ['serial-connection', 'midi-connection', 'mcp-connection']
								.map(id => document.querySelector('label[for="' + id + '"]').getBoundingClientRect().left);
							assert(labels.every(left => Math.abs(left - labels[0]) < 0.5),
								'Connection labels must stay aligned at ' + width);
							const nativeBounds = native.getBoundingClientRect();
							const nativeLabel = nativeLabelElement.getBoundingClientRect();
							assert(nativeBounds.left >= nativeLabel.left && nativeBounds.right <= nativeLabel.right, 'Native control must fit at ' + width);
							const platformBounds = platform.getBoundingClientRect();
							assert(platformBounds.left >= nativeBounds.right && platformBounds.right <= nativeLabel.right, 'Platform annotation must fit to the right of the checkbox at ' + width);
							for (const [prefix, settings, refreshType] of [
								['serial', base, 'getSerialPorts'],
								['midi', { ...base, type: 'midiSettings', connection: 'test', ports: ['test'] }, 'getMidiInputPorts'],
							]) {
								controls.render(settings);
								const connect = document.getElementById('connect-' + prefix);
								const select = document.getElementById(prefix + '-connection');
								const buttonBounds = connect.getBoundingClientRect();
								const selectBounds = select.getBoundingClientRect();
								assert(Math.abs(selectBounds.top + selectBounds.height / 2
									- buttonBounds.top - buttonBounds.height / 2) < 0.5,
									prefix + ' dropdown and action icons must stay on the same row at ' + width);
								const connection = document.querySelector('[aria-labelledby="connection-settings-heading"]');
								const top = connection.getBoundingClientRect().top;
								document.getElementById('refresh-' + prefix + '-ports').click();
								assert(messages.at(-1).type === refreshType, prefix + ' refresh must request updated ports');
								assert(Math.abs(connection.getBoundingClientRect().top - top) < 0.5, prefix + ' refresh moved Connection at ' + width);
								assert(Math.abs(select.getBoundingClientRect().width - selectBounds.width) < 0.5, prefix + ' refresh moved controls at ' + width);
								controls.render(settings);
								assert(Math.abs(connection.getBoundingClientRect().top - top) < 0.5, prefix + ' completed refresh moved Connection at ' + width);
								const error = 'Connection error '.repeat(20);
								controls.render({ ...settings, error });
								assert(Math.abs(connection.getBoundingClientRect().top - top) < 0.5, prefix + ' long error moved Connection at ' + width);
								assert(Math.abs(select.getBoundingClientRect().width - selectBounds.width) < 0.5, prefix + ' error moved controls at ' + width);
							}
						}
						controls.render({ type: 'buildSettings', folder: 'test', editable: true, saving: false,
							mcpEnabled: false, mcpSupported: true, values: {} });
						assert(!mcpConnection.disabled && !mcpConnect.disabled && mcpConnect.getAttribute('aria-pressed') === 'false', 'Available MCP server must be connectable');
						mcpConnect.click();
						assert(messages.at(-1).type === 'setMcpEnabled' && messages.at(-1).value === true, 'MCP connect click');
						controls.render({ type: 'buildSettings', folder: 'test', editable: true, saving: false,
							mcpEnabled: true, mcpSupported: true, values: {} });
						assert(mcpConnection.disabled && !mcpConnect.disabled
							&& mcpConnect.getAttribute('aria-pressed') === 'true'
							&& mcpConnect.title === 'Disconnect mmlx MCP',
						'Connected MCP selector must be disabled while disconnect remains available');
						mcpConnect.click();
						assert(messages.at(-1).type === 'setMcpEnabled' && messages.at(-1).value === false, 'MCP disconnect click');
						controls.render({ type: 'buildSettings', folder: 'test', editable: true, saving: false,
							mcpEnabled: false, mcpSupported: true, values: {} });
						assert(!mcpConnection.disabled, 'Disconnected MCP selector must be enabled');
						controls.render({ type: 'buildSettings', folder: 'test', editable: true, saving: false,
							mcpEnabled: false, mcpSupported: false, values: {} });
						assert(mcpConnection.disabled && mcpConnect.disabled, 'Unsupported MCP server must be disabled');
						api.postMessage({});
					} catch (error) { api.postMessage({ error: String(error) }); }
				</script></body>`);
			assert.strictEqual((await result).error, undefined);
		} finally { panel.dispose(); }
	});

	test('Connection settings list serial ports, save folder configuration and handle refresh failures', async function () {
		this.timeout(20000);
		const extension = vscode.extensions.all.find(extension => extension.packageJSON.name === 'mmlx-lsp');
		assert.ok(extension);
		const folder = vscode.workspace.workspaceFolders![0];
		const configuration = vscode.workspace.getConfiguration('mmlx', folder.uri);
		const setting = configuration.inspect<string>('serial.connection');
		const previous = vscode.workspace.workspaceFile ? setting?.workspaceFolderValue : setting?.workspaceValue;
		const nativeSetting = configuration.inspect<boolean>('serial.windowsNative');
		const previousNative = vscode.workspace.workspaceFile ? nativeSetting?.workspaceFolderValue : nativeSetting?.workspaceValue;
		const context = { extensionUri: extension.extensionUri, subscriptions: [] as vscode.Disposable[] };
		const events = new vscode.EventEmitter<void>();
		const messages = new vscode.EventEmitter<unknown>();
		type SerialMessage = { type: string; folder: string; connection: string; editable: boolean;
			loading: boolean; error: string; ports: { path: string; manufacturer?: string }[]; windowsNative: boolean; nativeAvailable: boolean };
		const updates = new vscode.EventEmitter<SerialMessage>();
		let latest: SerialMessage | undefined;
		let ports = [{ path: '/dev/ttyUSB10', manufacturer: 'NanoDrive8' }, { path: '/dev/ttyUSB2', manufacturer: 'USB' },
			{ path: '/dev/ttyUSB2', manufacturer: 'USB' }];
		let failure = false;
		const notifications: string[] = [];
		const showErrorMessage = vscode.window.showErrorMessage;
		vscode.window.showErrorMessage = ((message: string) => {
			notifications.push(message);
			return Promise.resolve(undefined);
		}) as typeof showErrorMessage;
		function waitFor(predicate: (message: SerialMessage) => boolean): Promise<SerialMessage> {
			if (latest && predicate(latest)) { return Promise.resolve(latest); }
			return new Promise((resolve, reject) => {
				const subscription = updates.event(message => {
					if (predicate(message)) { clearTimeout(timeout); subscription.dispose(); resolve(message); }
				});
				const timeout = setTimeout(() => { subscription.dispose(); reject(new Error('Serial update timed out')); }, 4000);
			});
		}
		const provider = new VoiceViewProvider(context as unknown as vscode.ExtensionContext, () => undefined, async () => {
			if (failure) { throw new Error('Enumeration failed'); }
			return ports;
		});
		const view = { visible: true, onDidChangeVisibility: events.event, onDidDispose: events.event,
			webview: { cspSource: 'https://test.invalid', asWebviewUri: (uri: vscode.Uri) => uri,
				onDidReceiveMessage: messages.event, postMessage: (message: SerialMessage) => {
					if (message.type === 'serialSettings') { latest = message; updates.fire(message); }
					return Promise.resolve(true);
				} }
		} as unknown as vscode.WebviewView;
		try {
			await provider.resolveWebviewView(view);
			messages.fire({ type: 'ready' });
			const listed = await waitFor(message => !message.loading && message.ports.length === 2);
			assert.match(view.webview.html, /<button id="connect-serial" class="output-connection"[^>]*aria-pressed="false" disabled><\/button>/);
			assert.deepStrictEqual(listed.ports.map(port => port.path), ['/dev/ttyUSB2', '/dev/ttyUSB10']);
			assert.strictEqual(listed.ports[1].manufacturer, 'NanoDrive8');
			assert.strictEqual(listed.nativeAvailable, process.platform === 'win32' && process.arch === 'x64');
			const nativeValue = listed.nativeAvailable;
			messages.fire({ type: 'updateSerialNative', folder: folder.uri.toString(), value: nativeValue });
			await waitFor(message => message.editable && message.windowsNative === nativeValue);
			assert.strictEqual(vscode.workspace.getConfiguration('mmlx', folder.uri).get('serial.windowsNative'), nativeValue);
			messages.fire({ type: 'updateSerialNative', folder: folder.uri.toString(), value: 'true' });
			assert.match(latest!.error, /Windows native/);
			if (!listed.nativeAvailable) {
				messages.fire({ type: 'updateSerialNative', folder: folder.uri.toString(), value: true });
				assert.match(latest!.error, /Windows x64/);
				assert.strictEqual(vscode.workspace.getConfiguration('mmlx', folder.uri).get('serial.windowsNative'), false);
			}
			messages.fire({ type: 'updateSerialConnection', folder: folder.uri.toString(), value: '/dev/ttyUSB2' });
			await waitFor(message => message.editable && message.connection === '/dev/ttyUSB2');
			assert.strictEqual(vscode.workspace.getConfiguration('mmlx', folder.uri).get('serial.connection'), '/dev/ttyUSB2');
			const text = new TextDecoder().decode(await vscode.workspace.fs.readFile(vscode.Uri.joinPath(folder.uri, '.vscode', 'settings.json')));
			assert.ok(text.includes('"mmlx.serial.connection"'));
			for (const value of ['/dev/unknown', 42]) {
				messages.fire({ type: 'updateSerialConnection', folder: folder.uri.toString(), value });
				assert.strictEqual(latest?.error, 'Invalid serial port.');
			}
			messages.fire({ type: 'updateSerialConnection', folder: 'file:///wrong-folder', value: '' });
			assert.strictEqual(vscode.workspace.getConfiguration('mmlx', folder.uri).get('serial.connection'), '/dev/ttyUSB2');
			ports = [];
			messages.fire({ type: 'getSerialPorts' });
			const removed = await waitFor(message => !message.loading && message.ports.length === 0);
			assert.strictEqual(removed.connection, '/dev/ttyUSB2');
			failure = true;
			messages.fire({ type: 'getSerialPorts' });
			await waitFor(message => !message.loading && message.error === 'Enumeration failed');
			assert.ok(notifications.includes('NanoDrive8: Enumeration failed'));
			assert.strictEqual(notifications.filter(message => message === 'NanoDrive8: Enumeration failed').length, 1);
			messages.fire({ type: 'updateSerialConnection', folder: folder.uri.toString(), value: '' });
			await waitFor(message => message.editable && message.connection === '');
			await configuration.update('serial.connection', '/dev/external', vscode.ConfigurationTarget.WorkspaceFolder);
			await waitFor(message => message.connection === '/dev/external');
		} finally {
			provider.dispose();
			for (const subscription of context.subscriptions) { subscription.dispose(); }
			vscode.window.showErrorMessage = showErrorMessage;
			await configuration.update('serial.connection', previous, vscode.ConfigurationTarget.WorkspaceFolder);
			await configuration.update('serial.windowsNative', previousNative, vscode.ConfigurationTarget.WorkspaceFolder);
			events.dispose(); messages.dispose(); updates.dispose();
		}
	});

	test('Build settings persist while MCP connection toggles only in memory', async function () {
		this.timeout(20000);
		const extension = vscode.extensions.all.find(extension => extension.packageJSON.name === 'mmlx-lsp');
		assert.ok(extension);
		const configurationProperties = extension.packageJSON.contributes.configuration.properties;
		assert.ok(!Object.hasOwn(configurationProperties, 'mmlx.mcp.enabled'));
		const folder = vscode.workspace.workspaceFolders?.[0];
		assert.ok(folder);
		const configuration = vscode.workspace.getConfiguration('mmlx', folder.uri);
		const keys = ['format', 'onSave', 'adpcmMode', 'loopCount', 'maxSeconds', 'pdx', 'outputDirectory'];
		const previous = keys.map(key => {
			const setting = configuration.inspect(`build.${key}`);
			return vscode.workspace.workspaceFile ? setting?.workspaceFolderValue : setting?.workspaceValue;
		});
		let mcpEnabled = false;
		const mcpServer = {
			get enabled() { return mcpEnabled; },
			setEnabled(enabled: boolean) { mcpEnabled = enabled; }
		};
		const context = { extensionUri: extension.extensionUri, subscriptions: [] as vscode.Disposable[] };
		const events = new vscode.EventEmitter<void>();
		const messages = new vscode.EventEmitter<unknown>();
		type SettingsMessage = { type: string; folder: string; editable: boolean; saving: boolean;
			error: string; values: Record<string, unknown>; mcpEnabled?: boolean; mcpSupported?: boolean; mcpEditable?: boolean };
		const updates = new vscode.EventEmitter<SettingsMessage>();
		let latest: SettingsMessage | undefined;
		const notifications: string[] = [];
		const showErrorMessage = vscode.window.showErrorMessage;
		vscode.window.showErrorMessage = ((message: string) => {
			notifications.push(message);
			return Promise.resolve(undefined);
		}) as typeof showErrorMessage;
		function waitFor(predicate: (message: SettingsMessage) => boolean): Promise<SettingsMessage> {
			if (latest && predicate(latest)) { return Promise.resolve(latest); }
			return new Promise((resolve, reject) => {
				const subscription = updates.event(message => {
					if (predicate(message)) { clearTimeout(timeout); subscription.dispose(); resolve(message); }
				});
				const timeout = setTimeout(() => { subscription.dispose(); reject(new Error('Settings update timed out')); }, 4000);
			});
		}
		const provider = new VoiceViewProvider(context as unknown as vscode.ExtensionContext, () => undefined,
			undefined, undefined, undefined, undefined, undefined, undefined, undefined, mcpServer);
		const view = { visible: true, onDidChangeVisibility: events.event, onDidDispose: events.event,
			webview: { cspSource: 'https://test.invalid', asWebviewUri: (uri: vscode.Uri) => uri,
				onDidReceiveMessage: messages.event, postMessage: (message: SettingsMessage) => {
					if (message.type === 'buildSettings') { latest = message; updates.fire(message); }
					return Promise.resolve(true);
				} }
		} as unknown as vscode.WebviewView;
		try {
			await provider.resolveWebviewView(view);
			await waitFor(message => message.editable && message.folder === folder.uri.toString());
			for (const [key, value] of [['format', 'vgm'], ['onSave', false], ['adpcmMode', 'lpf'], ['loopCount', 3],
				['maxSeconds', 123456], ['pdx', 'samples/test.pdx'], ['outputDirectory', 'generated']] as const) {
				messages.fire({ type: 'updateBuildSetting', folder: folder.uri.toString(), key, value });
				await waitFor(message => message.editable && !message.saving && message.values[key] === value);
				assert.strictEqual(vscode.workspace.getConfiguration('mmlx', folder.uri).get(`build.${key}`), value);
			}
			const text = new TextDecoder().decode(await vscode.workspace.fs.readFile(vscode.Uri.joinPath(folder.uri, '.vscode', 'settings.json')));
			assert.ok(text.includes('"mmlx.build.format"'));
			assert.ok(text.includes('"mmlx.build.maxSeconds"'));
			for (const [key, value] of [['format', 'invalid'], ['loopCount', -1], ['maxSeconds', 0], ['outputDirectory', '']] as const) {
				messages.fire({ type: 'updateBuildSetting', folder: folder.uri.toString(), key, value });
				assert.ok(latest?.error);
			}
			assert.ok(notifications.includes('Build settings: Invalid build setting.'));
			messages.fire({ type: 'updateBuildSetting', folder: 'file:///wrong-folder', key: 'format', value: 'mdx' });
			assert.strictEqual(vscode.workspace.getConfiguration('mmlx', folder.uri).get('build.format'), 'vgm');
			await configuration.update('build.format', 'mdx', vscode.ConfigurationTarget.WorkspaceFolder);
			await waitFor(message => message.values.format === 'mdx');
			const settingsBeforeMcp = await vscode.workspace.fs.readFile(vscode.Uri.joinPath(folder.uri, '.vscode', 'settings.json'));
			messages.fire({ type: 'setMcpEnabled', value: true });
			await waitFor(message => message.mcpEditable === true && !message.saving && message.mcpEnabled === true);
			assert.strictEqual(mcpEnabled, true);
			assert.deepStrictEqual(await vscode.workspace.fs.readFile(vscode.Uri.joinPath(folder.uri, '.vscode', 'settings.json')), settingsBeforeMcp);
			messages.fire({ type: 'setMcpEnabled', value: 'yes' });
			assert.strictEqual(latest?.error, 'Invalid MCP connection action.');
			messages.fire({ type: 'setMcpEnabled', value: false });
			await waitFor(message => message.mcpEditable === true && !message.saving && message.mcpEnabled === false);
			assert.strictEqual(mcpEnabled, false);
			assert.deepStrictEqual(await vscode.workspace.fs.readFile(vscode.Uri.joinPath(folder.uri, '.vscode', 'settings.json')), settingsBeforeMcp);
		} finally {
			provider.dispose();
			for (const subscription of context.subscriptions) { subscription.dispose(); }
			vscode.window.showErrorMessage = showErrorMessage;
			for (const [index, key] of keys.entries()) {
				await configuration.update(`build.${key}`, previous[index], vscode.ConfigurationTarget.WorkspaceFolder);
			}
			events.dispose(); messages.dispose(); updates.dispose();
		}
	});

	test('WASI MCP bridge serves analysis tools over local Streamable HTTP', async function () {
		this.timeout(30000);
		const extension = vscode.extensions.all.find(extension => extension.packageJSON.name === 'mmlx-lsp');
		assert.ok(extension);
		const output = vscode.window.createOutputChannel('mmlx MCP bridge test');
		const wasm = await Wasm.load();
		const module = await wasm.compile(vscode.Uri.joinPath(extension.extensionUri, 'server', 'target', 'wasm32-wasip1-threads',
			'release', 'mmlx-mcp-server.wasm'));
		const bridge = await WasiMcpHttpBridge.start(wasm, module, output);
		const folder = vscode.workspace.workspaceFolders?.[0]; assert.ok(folder);
		const workspaceIndex = vscode.workspace.workspaceFolders!.indexOf(folder);
		const workspaceSlug = folder.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'workspace';
		const workspaceId = `${workspaceIndex}-${workspaceSlug}`;
		const buildRelativeDirectory = `.mmlx-mcp-${randomUUID()}`;
		const buildDirectory = vscode.Uri.joinPath(folder.uri, buildRelativeDirectory);
		let buildDirectoryCreated = false;
		const request = async (message: Record<string, unknown>) => fetch(bridge.uri.toString(), {
			method: 'POST',
			headers: { 'content-type': 'application/json', ...bridge.headers },
			body: JSON.stringify(message)
		});
		try {
			await vscode.workspace.fs.createDirectory(buildDirectory);
			buildDirectoryCreated = true;
			const initialized = await request({ jsonrpc: '2.0', id: 1, method: 'initialize',
				params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } } });
			assert.strictEqual(initialized.status, 200);
			assert.strictEqual((await initialized.json()).result.serverInfo.name, 'mmlx-mcp-server');
			assert.strictEqual((await request({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
			const tools = await request({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
			const listedTools = (await tools.json()).result.tools as Array<{
				name: string;
				description: string;
				inputSchema: { required?: string[] };
			}>;
			const toolNames = listedTools.map((tool) => tool.name).sort();
			assert.deepStrictEqual(toolNames, ['mdx_parse', 'mdx_stream', 'mml_check', 'mml_command_reference', 'mml_grammar',
				'mml_parse', 'mml_vgm_trace', 'mmlx_build_mdx', 'mmlx_build_pdx', 'mmlx_build_vgm', 'mmlx_help',
				'mmlx_workspaces', 'vgm_parse', 'vgm_stream'].sort());
			for (const [toolName, required] of Object.entries({
				mmlx_build_mdx: ['workspace', 'input_path', 'output_path'],
				mmlx_build_pdx: ['workspace', 'manifest_path', 'output_path'],
				mmlx_build_vgm: ['workspace', 'input_path', 'output_path'],
				vgm_parse: ['workspace', 'input_path', 'output_path'],
				vgm_stream: ['workspace', 'input_path', 'output_path'],
				mdx_parse: ['workspace', 'input_path', 'output_path'],
				mdx_stream: ['workspace', 'input_path', 'output_path'],
				mml_parse: ['source', 'start_command', 'max_commands'],
				mml_vgm_trace: ['source', 'tick', 'radius', 'max_commands']
			})) {
				assert.deepStrictEqual(listedTools.find((tool) => tool.name === toolName)?.inputSchema.required, required);
			}
			for (const toolName of ['mml_parse', 'mml_vgm_trace']) {
				assert.match(listedTools.find((tool) => tool.name === toolName)?.description ?? '', /smallest useful/);
			}
			for (const toolName of ['vgm_parse', 'mdx_parse']) {
				assert.match(listedTools.find((tool) => tool.name === toolName)?.description ?? '', /Required: workspace, input_path.*output_path/);
			}
			const workspaces = await request({ jsonrpc: '2.0', id: 11, method: 'tools/call',
				params: { name: 'mmlx_workspaces', arguments: {} } });
			const workspaceList = JSON.parse((await workspaces.json()).result.content[0].text);
			assert.ok(workspaceList.workspaces.some((item: { id: string }) => item.id === workspaceId));
			const mmlPath = vscode.Uri.joinPath(buildDirectory, 'song.mml');
			const mdxPath = vscode.Uri.joinPath(buildDirectory, 'song.mdx');
			await vscode.workspace.fs.writeFile(mmlPath, Buffer.from('A r4'));
			const builtMdx = await request({ jsonrpc: '2.0', id: 12, method: 'tools/call',
				params: { name: 'mmlx_build_mdx', arguments: {
					workspace: workspaceId,
					input_path: `${buildRelativeDirectory}/song.mml`,
					output_path: `${buildRelativeDirectory}/song.mdx`
				} } });
			const builtMdxResponse = await builtMdx.json();
			assert.ok(builtMdxResponse.result?.content, JSON.stringify(builtMdxResponse));
			const mdxResult = JSON.parse(builtMdxResponse.result.content[0].text);
			assert.strictEqual(mdxResult.format, 'MDX');
			assert.strictEqual((await vscode.workspace.fs.readFile(mdxPath)).byteLength, mdxResult.byte_length);
			const mdxParsePath = vscode.Uri.joinPath(buildDirectory, 'song-parse.txt');
			const parsedMdx = await request({ jsonrpc: '2.0', id: 17, method: 'tools/call',
				params: { name: 'mdx_parse', arguments: {
					workspace: workspaceId,
					input_path: `${buildRelativeDirectory}/song.mdx`,
					output_path: `${buildRelativeDirectory}/song-parse.txt`
				} } });
			const parsedMdxResponse = await parsedMdx.json();
			assert.ok(parsedMdxResponse.result?.content, JSON.stringify(parsedMdxResponse));
			const mdxParseResult = JSON.parse(parsedMdxResponse.result.content[0].text);
			assert.strictEqual(mdxParseResult.format, 'MDX');
			assert.ok(mdxParseResult.command_count > 0);
			assert.strictEqual((await vscode.workspace.fs.readFile(mdxParsePath)).byteLength, mdxParseResult.byte_length);
			const vgmPath = vscode.Uri.joinPath(buildDirectory, 'song.vgm');
			const builtVgm = await request({ jsonrpc: '2.0', id: 15, method: 'tools/call',
				params: { name: 'mmlx_build_vgm', arguments: {
					workspace: workspaceId,
					input_path: `${buildRelativeDirectory}/song.mml`,
					output_path: `${buildRelativeDirectory}/song.vgm`
				} } });
			const vgmResponse = await builtVgm.json();
			assert.ok(vgmResponse.result?.content, JSON.stringify(vgmResponse));
			const vgmResult = JSON.parse(vgmResponse.result.content[0].text);
			assert.strictEqual(vgmResult.format, 'VGM');
			assert.strictEqual(vgmResult.max_seconds, 1200);
			assert.strictEqual((await vscode.workspace.fs.readFile(vgmPath)).byteLength, vgmResult.byte_length);
			const vgmFromMdxPath = vscode.Uri.joinPath(buildDirectory, 'song-from-mdx.vgm');
			const builtVgmFromMdx = await request({ jsonrpc: '2.0', id: 16, method: 'tools/call',
				params: { name: 'mmlx_build_vgm', arguments: {
					workspace: workspaceId,
					input_path: `${buildRelativeDirectory}/song.mdx`,
					output_path: `${buildRelativeDirectory}/song-from-mdx.vgm`,
					adpcm_mode: 'resample',
					loop_count: 2,
					max_seconds: 1000
				} } });
			const vgmFromMdxResponse = await builtVgmFromMdx.json();
			assert.ok(vgmFromMdxResponse.result?.content, JSON.stringify(vgmFromMdxResponse));
			const vgmFromMdxResult = JSON.parse(vgmFromMdxResponse.result.content[0].text);
			assert.strictEqual(vgmFromMdxResult.format, 'VGM');
			assert.strictEqual(vgmFromMdxResult.loop_count, 2);
			assert.strictEqual(vgmFromMdxResult.max_seconds, 1000);
			assert.strictEqual((await vscode.workspace.fs.readFile(vgmFromMdxPath)).byteLength, vgmFromMdxResult.byte_length);
			const duplicateMdx = await request({ jsonrpc: '2.0', id: 13, method: 'tools/call',
				params: { name: 'mmlx_build_mdx', arguments: {
					workspace: workspaceId,
					input_path: `${buildRelativeDirectory}/song.mml`,
					output_path: `${buildRelativeDirectory}/song.mdx`
				} } });
			const duplicateMdxResponse = await duplicateMdx.json();
			assert.ok(duplicateMdxResponse.error);
			assert.strictEqual((await vscode.workspace.fs.readFile(mdxPath)).byteLength, mdxResult.byte_length);
			const wavPath = vscode.Uri.joinPath(buildDirectory, 'tone.wav');
			const manifestPath = vscode.Uri.joinPath(buildDirectory, 'bank.pdx.json');
			const pdxPath = vscode.Uri.joinPath(buildDirectory, 'bank.pdx');
			await vscode.workspace.fs.writeFile(wavPath, pcm16MonoWav([-32768, 0, 32767]));
			await vscode.workspace.fs.writeFile(manifestPath, Buffer.from(JSON.stringify({
				version: 1, samples: [{ bank: 0, voiceNo: 0, wav: 'tone.wav' }]
			})));
			const builtPdx = await request({ jsonrpc: '2.0', id: 14, method: 'tools/call',
				params: { name: 'mmlx_build_pdx', arguments: {
					workspace: workspaceId,
					manifest_path: `${buildRelativeDirectory}/bank.pdx.json`,
					output_path: `${buildRelativeDirectory}/bank.pdx`
				} } });
			const builtPdxResponse = await builtPdx.json();
			assert.ok(builtPdxResponse.result?.content, JSON.stringify(builtPdxResponse));
			const pdxResult = JSON.parse(builtPdxResponse.result.content[0].text);
			assert.strictEqual(pdxResult.format, 'PDX');
			assert.strictEqual((await vscode.workspace.fs.readFile(pdxPath)).byteLength, pdxResult.byte_length);
			const help = await request({ jsonrpc: '2.0', id: 8, method: 'tools/call',
				params: { name: 'mmlx_help', arguments: {} } });
			const helpText = JSON.parse((await help.json()).result.content[0].text);
			assert.ok(helpText.formats.MML.includes('mml_parse'));
			const commands = await request({ jsonrpc: '2.0', id: 9, method: 'tools/call',
				params: { name: 'mml_command_reference', arguments: {} } });
			const commandList = JSON.parse((await commands.json()).result.content[0].text);
			assert.ok(commandList.command_count > 0);
			assert.ok(commandList.commands.some((command: { command: string }) => command.command === 't'));
			const grammar = await request({ jsonrpc: '2.0', id: 10, method: 'tools/call',
				params: { name: 'mml_grammar', arguments: {} } });
			const grammarText = JSON.parse((await grammar.json()).result.content[0].text);
			assert.strictEqual(grammarText.copied_from, 'crates/mmlx/src/mdx/mml.pest');
			assert.ok(grammarText.grammar.includes('document = { SOI ~ line* ~ EOI }'));
			const parsedMml = await request({ jsonrpc: '2.0', id: 4, method: 'tools/call',
				params: { name: 'mml_parse', arguments: { source: 'A r4', start_command: 0, max_commands: 20 } } });
			assert.strictEqual(JSON.parse((await parsedMml.json()).result.content[0].text).format, 'MML');
			const checkedMml = await request({ jsonrpc: '2.0', id: 5, method: 'tools/call',
				params: { name: 'mml_check', arguments: { source: 'A r4' } } });
			assert.strictEqual(JSON.parse((await checkedMml.json()).result.content[0].text).playback_check, 'passed');
			const tracedMml = await request({ jsonrpc: '2.0', id: 6, method: 'tools/call',
				params: { name: 'mml_vgm_trace', arguments: { source: 'A t120 o4 c4', tick: 2, radius: 1, max_commands: 20 } } });
			const trace = JSON.parse((await tracedMml.json()).result.content[0].text);
			assert.strictEqual(trace.requested_tick, 2);
			assert.strictEqual(trace.start_tick, 1);
			assert.strictEqual(trace.end_tick, 3);
			assert.ok(trace.commands.length > 0);
			const payloadSize = 11 * 1024 * 1024;
			const vgm = Buffer.alloc(0x40 + 7 + payloadSize + 1);
			vgm.write('Vgm ', 0, 'ascii');
			vgm.writeUInt32LE(vgm.length - 4, 4);
			vgm.writeUInt32LE(0x171, 8);
			vgm.writeUInt32LE(0x0c, 0x34);
			vgm[0x40] = 0x67;
			vgm[0x41] = 0x66;
			vgm[0x42] = 0;
			vgm.writeUInt32LE(payloadSize, 0x43);
			vgm[vgm.length - 1] = 0x66;
			const largeVgmPath = vscode.Uri.joinPath(buildDirectory, 'large.vgm');
			const largeVgmParsePath = vscode.Uri.joinPath(buildDirectory, 'large-vgm-parse.txt');
			await vscode.workspace.fs.writeFile(largeVgmPath, vgm);
			const parsedLargeVgm = await request({ jsonrpc: '2.0', id: 7, method: 'tools/call',
				params: { name: 'vgm_parse', arguments: {
					workspace: workspaceId,
					input_path: `${buildRelativeDirectory}/large.vgm`,
					output_path: `${buildRelativeDirectory}/large-vgm-parse.txt`
				} } });
			const largeVgmResponse = await parsedLargeVgm.json();
			assert.ok(largeVgmResponse.result?.content, JSON.stringify(largeVgmResponse));
			const largeVgm = JSON.parse(largeVgmResponse.result.content[0].text);
			assert.strictEqual(largeVgm.format, 'VGM');
			assert.ok(largeVgm.command_count > 0);
			const largeVgmOutput = await vscode.workspace.fs.readFile(largeVgmParsePath);
			assert.strictEqual(largeVgmOutput.byteLength, largeVgm.byte_length);
			assert.match(new TextDecoder().decode(largeVgmOutput), /DataBlock\(UncompressedStream\(Ym2612Pcm\), size=11534336\)/);
		} finally {
			try {
				if (buildDirectoryCreated) {
					await vscode.workspace.fs.delete(buildDirectory, { recursive: true, useTrash: false });
				}
			} finally {
				await bridge.disposeAsync();
				output.dispose();
			}
		}
	});

	test('PDX Utils opens a valid untitled manifest template', async function () {
		this.timeout(15000);
		const extension = vscode.extensions.all.find(extension => extension.packageJSON.name === 'mmlx-lsp');
		assert.ok(extension);
		const context = { extensionUri: extension.extensionUri, subscriptions: [] as vscode.Disposable[] };
		const events = new vscode.EventEmitter<void>();
		const messages = new vscode.EventEmitter<unknown>();
		const provider = new VoiceViewProvider(context as unknown as vscode.ExtensionContext, () => undefined);
		const view = { visible: true, onDidChangeVisibility: events.event, onDidDispose: events.event,
			webview: { cspSource: 'https://test.invalid', asWebviewUri: (uri: vscode.Uri) => uri,
				onDidReceiveMessage: messages.event, postMessage: async () => true, options: {}, html: '' } } as unknown as vscode.WebviewView;
		let subscription: vscode.Disposable | undefined;
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await provider.resolveWebviewView(view);
			const openExample = () => new Promise<vscode.TextDocument>((resolve, reject) => {
				clearTimeout(timer);
				subscription?.dispose();
				subscription = vscode.window.onDidChangeActiveTextEditor(editor => {
					if (editor?.document.isUntitled && editor.document.languageId === 'json') { resolve(editor.document); }
				});
				timer = setTimeout(() => reject(new Error('PDX JSON example did not open')), 8000);
				messages.fire({ type: 'openPdxStarter' });
			});
			const document = await openExample();
			assert.strictEqual(document.uri.scheme, 'untitled');
			assert.strictEqual(document.languageId, 'json');
			const templatePath = vscode.Uri.joinPath(extension.extensionUri, 'assets', 'webview', 'example.pdx.json');
			const expected = new TextDecoder().decode(await vscode.workspace.fs.readFile(templatePath));
			assert.strictEqual(document.getText(), expected);
			const manifest = JSON.parse(document.getText()) as { version: number; samples: { bank: number; voiceNo: number; wav: string }[] };
			assert.strictEqual(manifest.version, 1);
			assert.deepStrictEqual(manifest.samples[0], { bank: 0, voiceNo: 0, wav: 'samples/kick.wav' });
			const packageJson = extension.packageJSON as { contributes: { jsonValidation: { fileMatch: string; url: string }[] } };
			assert.deepStrictEqual(packageJson.contributes.jsonValidation, [{ fileMatch: '*.pdx.json', url: './assets/schemas/pdx.schema.json' }]);
			const schema = JSON.parse(new TextDecoder().decode(await vscode.workspace.fs.readFile(
				vscode.Uri.joinPath(extension.extensionUri, 'assets', 'schemas', 'pdx.schema.json')))) as {
				properties: { samples: { items: { properties: { bank: { maximum: number }; voiceNo: { maximum: number }; wav: { type: string } } } } };
			};
			assert.strictEqual(schema.properties.samples.items.properties.bank.maximum, 31);
			assert.strictEqual(schema.properties.samples.items.properties.voiceNo.maximum, 95);
			assert.strictEqual(schema.properties.samples.items.properties.wav.type, 'string');
		} finally {
			clearTimeout(timer);
			subscription?.dispose();
			provider.dispose();
			for (const item of context.subscriptions) { item.dispose(); }
			events.dispose();
			messages.dispose();
			await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
		}
	});

	test('FM voice edits preserve source and support undo while rejecting stale and invalid changes', async function () {
		this.timeout(20000);
		const extension = vscode.extensions.all.find(extension => extension.packageJSON.name === 'mmlx-lsp');
		assert.ok(extension);
		const source = '/* 日本 🎵 */ @7 = {\n' + '31, 12,  4,  8,  6,  20, 1,  2, 3, 1, 0,\n'.repeat(4) + '5,3,15\n}\nA @7 c4\n';
		const document = await vscode.workspace.openTextDocument({ language: 'mmlx', content: source });
		const editor = await vscode.window.showTextDocument(document);
		const position = document.positionAt(source.indexOf('@7'));
		editor.selection = new vscode.Selection(position, position);
		const context = { extensionUri: extension.extensionUri, subscriptions: [] as vscode.Disposable[] };
		const events = new vscode.EventEmitter<void>();
		const messages = new vscode.EventEmitter<unknown>();
		type PanelMessage = { type: string; editable: boolean; editToken: number | null; retained: boolean;
			warning?: string[]; name?: string | null; voice: { algorithm: number; operators: Record<string, number>[] } };
		const updates = new vscode.EventEmitter<PanelMessage>();
		let latest: PanelMessage | undefined;
		function waitFor(predicate: (message: PanelMessage) => boolean): Promise<PanelMessage> {
			if (latest && predicate(latest)) { return Promise.resolve(latest); }
			return new Promise((resolve, reject) => {
				const subscription = updates.event(message => {
					if (predicate(message)) { clearTimeout(timeout); subscription.dispose(); resolve(message); }
				});
				const timeout = setTimeout(() => { subscription.dispose(); reject(new Error('Voice update timed out')); }, 4000);
			});
		}
		let voiceRequests = 0;
		let voiceUpdates = 0;
		const client = {
			isRunning: () => true,
			code2ProtocolConverter: { asTextDocumentPositionParams: (_document: vscode.TextDocument, position: vscode.Position) => ({ position }) },
			sendRequest: async (_method: string, params: { position: vscode.Position }) => {
				voiceRequests++;
				const text = document.getText();
				const offset = document.offsetAt(new vscode.Position(params.position.line, params.position.character));
				if (offset < text.indexOf('@7') || offset > text.indexOf('}')) { return null; }
				const start = text.indexOf('{') + 1;
				const matches = [...text.slice(start, text.indexOf('}')).matchAll(/\d+/g)];
				const values = matches.map(match => Number(match[0]));
				const fields = ['ar', 'd1r', 'd2r', 'rr', 'd1l', 'tl', 'ks', 'mul', 'dt1', 'dt2', 'ame'];
				const limits = [...Array.from({ length: 4 }, () => [31, 31, 31, 15, 15, 127, 3, 15, 7, 3, 1]).flat(), 7, 7, 15];
				const invalidParameters = values.flatMap((value, index) => value > limits[index]
					? [`${index < 44 ? `OP${Math.floor(index / 11) + 1} ${fields[index % 11].toUpperCase()}` : ['CON', 'FL', 'OP'][index - 44]}: ${value} (0-${limits[index]})`]
					: []);
				if (invalidParameters.length) { return { invalidParameters, number: 7, name: 'Grand Piano' }; }
				return { number: 7, algorithm: values[44], feedback: values[45], operatorMask: values[46],
					position: document.positionAt(text.indexOf('@7')),
					range: { start: document.positionAt(text.indexOf('@7')), end: document.positionAt(text.indexOf('}') + 1) },
					parameterRanges: matches.map(match => ({ start: document.positionAt(start + match.index),
						end: document.positionAt(start + match.index + match[0].length) })),
					operators: Array.from({ length: 4 }, (_, operator) =>
						Object.fromEntries(fields.map((field, index) => [field, values[operator * 11 + index]]))) };
			}
		} as unknown as LanguageClient;
		const provider = new VoiceViewProvider(context as unknown as vscode.ExtensionContext, () => client);
		const view = { visible: true, onDidChangeVisibility: events.event, onDidDispose: events.event,
			webview: { cspSource: 'https://test.invalid', asWebviewUri: (uri: vscode.Uri) => uri,
				onDidReceiveMessage: messages.event, postMessage: (message: PanelMessage) => {
					if (message.type === 'voice') { voiceUpdates++; latest = message; updates.fire(message); }
					return Promise.resolve(true);
				} }
		} as unknown as vscode.WebviewView;
		try {
			await provider.resolveWebviewView(view);
			const baseline = await waitFor(message => message.editable);
			const baselineVersion = document.version;
			const baselineRequests = voiceRequests;
			const baselineUpdates = voiceUpdates;
			for (const offset of [source.indexOf('12,'), source.indexOf('5,3,15'), source.indexOf('}')]) {
				const selected = document.positionAt(offset);
				editor.selection = new vscode.Selection(selected, selected);
				await new Promise(resolve => setTimeout(resolve, 180));
				assert.strictEqual(voiceRequests, baselineRequests, 'Same-voice movement must not request a reload');
				assert.strictEqual(voiceUpdates, baselineUpdates, 'Same-voice movement must not redraw or disable controls');
				assert.strictEqual(latest?.editToken, baseline.editToken);
				assert.ok(latest?.editable);
			}
			for (const changes of [[], null, [null], [{ index: 0, value: 20 }, { index: 5, value: 128 }],
				[{ index: 0, value: 20 }, { index: 0, value: 21 }]]) {
				messages.fire({ type: 'editVoice', token: baseline.editToken, changes });
			}
			assert.strictEqual(document.version, baselineVersion);
			messages.fire({ type: 'editVoice', token: baseline.editToken, changes: [{ index: 0, value: 5 }, { index: 5, value: 127 }] });
			await waitFor(message => message.editable && message.voice.operators[0].ar === 5 && message.voice.operators[0].tl === 127);
			const grouped = source.replace('31, 12', ' 5, 12').replace('  20', ' 127');
			assert.strictEqual(document.getText(), grouped);
			assert.deepStrictEqual(document.getText().split('\n').map(line => [...line.matchAll(/,/g)].map(match => match.index)),
				source.split('\n').map(line => [...line.matchAll(/,/g)].map(match => match.index)));
			await vscode.commands.executeCommand('undo');
			await waitFor(message => message.editable && message.voice.operators[0].ar === 31 && message.voice.operators[0].tl === 20);
			assert.strictEqual(document.getText(), source);
			await vscode.commands.executeCommand('redo');
			await waitFor(message => message.editable && message.voice.operators[0].ar === 5 && message.voice.operators[0].tl === 127);
			assert.strictEqual(document.getText(), grouped);
			await vscode.commands.executeCommand('undo');
			await waitFor(message => message.editable && message.voice.operators[0].ar === 31 && message.voice.operators[0].tl === 20);
			const initial = await waitFor(message => message.editable);
			messages.fire({ type: 'editVoice', token: initial.editToken, index: 5, value: 99 });
			messages.fire({ type: 'editVoice', token: initial.editToken, index: 44, value: 6 });
			const edited = await waitFor(message => message.editable && message.voice.operators[0].tl === 99);
			const expected = source.replace('  20', '  99');
			assert.strictEqual(document.getText(), expected);
			const version = document.version;
			for (const request of [
				{ token: initial.editToken, index: 44, value: 6 },
				{ token: edited.editToken, index: 5, value: 128 },
				{ token: edited.editToken, index: 44, value: 8 },
				{ token: edited.editToken, index: 45, value: 8 },
				{ token: edited.editToken, index: 46, value: 16 },
				{ token: edited.editToken, index: -1, value: 0 },
				{ token: edited.editToken, index: 47, value: 0 },
				{ token: edited.editToken, index: 5, value: -1 },
				{ token: edited.editToken, index: 5, value: 1.5 }
			]) { messages.fire({ type: 'editVoice', ...request }); }
			assert.strictEqual(document.version, version);
			await vscode.commands.executeCommand('undo');
			await waitFor(message => message.editable && message.voice.operators[0].tl === 20);
			assert.strictEqual(document.getText(), source);
			await vscode.commands.executeCommand('redo');
			const redone = await waitFor(message => message.editable && message.voice.operators[0].tl === 99);
			assert.strictEqual(document.getText(), expected);
			const prefix = '/* external edit */\n';
			const external = new vscode.WorkspaceEdit();
			external.insert(document.uri, new vscode.Position(0, 0), prefix);
			assert.ok(await vscode.workspace.applyEdit(external));
			messages.fire({ type: 'editVoice', token: redone.editToken, index: 44, value: 7 });
			const refreshed = await waitFor(message => message.editable && message.editToken !== redone.editToken);
			assert.strictEqual(document.getText(), prefix + expected);
			messages.fire({ type: 'editVoice', token: refreshed.editToken, index: 44, value: 6 });
			const changed = await waitFor(message => message.editable && message.voice.algorithm === 6);
			assert.strictEqual(document.getText(), prefix + expected.replace('5,3,15', '6,3,15'));
			const outside = document.positionAt(document.getText().indexOf('A @7'));
			editor.selection = new vscode.Selection(outside, outside);
			await waitFor(message => message.retained && !message.editable);
			messages.fire({ type: 'editVoice', token: changed.editToken, index: 44, value: 7 });
			assert.strictEqual(document.getText(), prefix + expected.replace('5,3,15', '6,3,15'));
			const compact = source.replace(/, +/g, ',').replaceAll('\n31,', '\n\t31,')
				.replace('@7 = {\n', '@7 = {\n/* operators */\n').replaceAll('\n', '\r\n');
			const reset = new vscode.WorkspaceEdit();
			reset.set(document.uri, [vscode.TextEdit.replace(new vscode.Range(document.positionAt(0),
				document.positionAt(document.getText().length)), compact), vscode.TextEdit.setEndOfLine(vscode.EndOfLine.CRLF)]);
			assert.ok(await vscode.workspace.applyEdit(reset));
			const selected = document.positionAt(document.getText().indexOf('@7'));
			editor.selection = new vscode.Selection(selected, selected);
			const compactVoice = await waitFor(message => message.editable && message.voice.operators[0].tl === 20);
			messages.fire({ type: 'editVoice', token: compactVoice.editToken, changes: [{ index: 0, value: 5 }, { index: 5, value: 127 }] });
			const alignedVoice = await waitFor(message => message.editable && message.voice.operators[0].tl === 127);
			const aligned = compact.replace('31,12,4,8,6,20,1,2,3,1,0,', ' 5,12, 4, 8, 6,127,1, 2,3,1,0,')
				.replaceAll('31,12,4,8,6,20,1,2,3,1,0,', '31,12, 4, 8, 6, 20,1, 2,3,1,0,');
			assert.strictEqual(document.getText(), aligned);
			messages.fire({ type: 'editVoice', token: alignedVoice.editToken, changes: [{ index: 0, value: 31 }, { index: 5, value: 0 }] });
			await waitFor(message => message.editable && message.voice.operators[0].tl === 0);
			assert.strictEqual(document.getText(), aligned.replace(' 5,12', '31,12').replace('6,127', '6,  0'));
			assert.deepStrictEqual(document.getText().split('\r\n').map(line => [...line.matchAll(/,/g)].map(match => match.index)),
				aligned.split('\r\n').map(line => [...line.matchAll(/,/g)].map(match => match.index)));
			await vscode.commands.executeCommand('undo');
			await waitFor(message => message.editable && message.voice.operators[0].tl === 127);
			assert.strictEqual(document.getText(), aligned);
			await vscode.commands.executeCommand('undo');
			await waitFor(message => message.editable && message.voice.operators[0].tl === 20);
			assert.strictEqual(document.getText(), compact);
			const invalidVoice = new vscode.WorkspaceEdit();
			const firstAr = document.positionAt(document.getText().indexOf('31,'));
			invalidVoice.replace(document.uri, new vscode.Range(firstAr, firstAr.translate(0, 2)), '32');
			assert.ok(await vscode.workspace.applyEdit(invalidVoice));
			const warning = await waitFor(message => !!message.warning?.length);
			assert.ok(!warning.retained && !warning.editable && warning.voice === null,
				'Invalid voice values should clear the previous voice instead of appearing merely retained');
			assert.strictEqual(warning.name, 'Grand Piano', 'Invalid voice state should preserve the adjacent voice name');
		} finally {
			provider.dispose();
			for (const subscription of context.subscriptions) { subscription.dispose(); }
			events.dispose(); messages.dispose(); updates.dispose();
			await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
		}
	});

	test('initializes MDX diagnostics and completion with an explicit dialect', async function () {
		this.timeout(30000);
		const extension = vscode.extensions.all.find(extension => extension.packageJSON.name === 'mmlx-lsp');
		assert.ok(extension);
		const setting = extension.packageJSON.contributes.configuration.properties['mmlx.dialect'];
		assert.strictEqual(setting.default, 'mdx');
		assert.deepStrictEqual(setting.enum, ['mdx']);
		await extension.activate();
		const configuration = vscode.workspace.getConfiguration('mmlx');
		const previous = configuration.inspect<string>('dialect')?.workspaceValue;
		try {
			await configuration.update('dialect', 'mdx', vscode.ConfigurationTarget.Workspace);
			await vscode.commands.executeCommand('mmlx.restartLanguageServer');
			const document = await vscode.workspace.openTextDocument({ language: 'mmlx', content: 'A @42 c4' });
			await waitForDiagnostics(document.uri, 1);
			const diagnostic = vscode.languages.getDiagnostics(document.uri).find(item => item.source === 'mmlx');
			assert.strictEqual(diagnostic?.code, 'mmlx.mdx.playback');
			const completionDocument = await vscode.workspace.openTextDocument({ language: 'mmlx', content: 'A ' });
			const result = await vscode.commands.executeCommand<vscode.CompletionList>(
				'vscode.executeCompletionItemProvider', completionDocument.uri, new vscode.Position(0, 2));
			assert.ok(result?.items.some(item => item.filterText === '@t'));
		} finally {
			await configuration.update('dialect', previous, vscode.ConfigurationTarget.Workspace);
			await vscode.commands.executeCommand('mmlx.restartLanguageServer');
		}
	});

	test('shows voice references and offers defined voices in @ completion', async function () {
		this.timeout(30000);
		const extension = vscode.extensions.all.find(extension => extension.packageJSON.name === 'mmlx-lsp');
		assert.ok(extension);
		await extension.activate();
		const voice = '@3 = {\n' + '31,0,0,15,0,32,0,1,0,0,0,\n'.repeat(4) + '7,0,15\n}\n';
		const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
		assert.ok(workspaceFolder, 'reference navigation test needs a workspace folder');
		const uri = vscode.Uri.joinPath(workspaceFolder.uri, `.mmlx-voice-refs-${randomUUID()}.mml`);
		await vscode.workspace.fs.writeFile(uri, Buffer.from(`${voice}A @3 c4 @3\n`));
		try {
			const document = await vscode.workspace.openTextDocument(uri);
			const lenses = await vscode.commands.executeCommand<vscode.CodeLens[]>(
				'vscode.executeCodeLensProvider', document.uri);
			assert.strictEqual(lenses?.length, 1);
			assert.match(lenses[0].command?.title ?? '', /2 (references|件の参照)/);
			assert.strictEqual(lenses[0].command?.command, 'mmlx.showVoiceReferences');
			await vscode.window.showTextDocument(document);
			const protocolUri = String(lenses[0].command?.arguments?.[0]);
			assert.notStrictEqual(protocolUri, document.uri.toString(), 'workspace URIs should be translated for WASM');
			await vscode.commands.executeCommand(
				lenses[0].command!.command,
				...(lenses[0].command!.arguments ?? [])
			);
			assert.strictEqual(
				vscode.window.activeTextEditor?.document.uri.toString(),
				document.uri.toString(),
				'reference navigation must not try to open the WASM mount path'
			);
			const completion = await vscode.commands.executeCommand<vscode.CompletionList>(
				'vscode.executeCompletionItemProvider', document.uri, new vscode.Position(7, 3), '@');
			const definedVoice = completion?.items.find(item => item.label === '@3');
			assert.ok(definedVoice);
			assert.strictEqual(definedVoice.detail, 'Defined FM voice');
		} finally {
			await vscode.workspace.fs.delete(uri);
		}
	});

	test('shows macro references and offers defined macros in $ completion', async function () {
		this.timeout(30000);
		const extension = vscode.extensions.all.find(extension => extension.packageJSON.name === 'mmlx-lsp');
		assert.ok(extension);
		await extension.activate();
		const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
		assert.ok(workspaceFolder, 'macro reference navigation test needs a workspace folder');
		const uri = vscode.Uri.joinPath(workspaceFolder.uri, `.mmlx-macro-refs-${randomUUID()}.mml`);
		await vscode.workspace.fs.writeFile(uri, Buffer.from('$A={r4}\nA $A $A\n'));
		try {
			const document = await vscode.workspace.openTextDocument(uri);
			const lenses = await vscode.commands.executeCommand<vscode.CodeLens[]>(
				'vscode.executeCodeLensProvider', document.uri);
			assert.strictEqual(lenses?.length, 1);
			assert.match(lenses[0].command?.title ?? '', /2 (references|件の参照)/);
			assert.strictEqual(lenses[0].command?.command, 'mmlx.showMacroReferences');
			await vscode.window.showTextDocument(document);
			await vscode.commands.executeCommand(
				lenses[0].command!.command,
				...(lenses[0].command!.arguments ?? [])
			);
			assert.strictEqual(
				vscode.window.activeTextEditor?.document.uri.toString(),
				document.uri.toString(),
				'macro reference navigation must resolve the workspace URI'
			);

			const completion = await vscode.commands.executeCommand<vscode.CompletionList>(
				'vscode.executeCompletionItemProvider', document.uri, new vscode.Position(1, 6), '$');
			const definedMacro = completion?.items.find(item => item.label === '$A');
			assert.ok(definedMacro);
			assert.strictEqual(definedMacro.detail, 'MML macro');

			const definitionDocument = await vscode.workspace.openTextDocument({
				language: 'mmlx',
				content: '$'
			});
			const definitionCompletion = await vscode.commands.executeCommand<vscode.CompletionList>(
				'vscode.executeCompletionItemProvider',
				definitionDocument.uri,
				new vscode.Position(0, 1),
				'$'
			);
			const definitionGuide = definitionCompletion?.items.find(
				item => item.detail === '$<A-Z> = { ... }'
			);
			assert.ok(definitionGuide, 'typing $ outside a track should offer the macro definition guide');
		} finally {
			await vscode.workspace.fs.delete(uri);
		}
	});

	test('formats FM voice definitions without changing other MML', async function () {
		this.timeout(30000);
		const extension = vscode.extensions.all.find(extension => extension.packageJSON.name === 'mmlx-lsp');
		assert.ok(extension);
		await extension.activate();
		const source = '@7 = {\n/* old voice comments */\n'
			+ '31, 12, 4, 8, 6, 20, 1, 2, 3, 1, 0,\n'.repeat(4)
			+ '5, 3, 15\n}\nA c4\n';
		const document = await vscode.workspace.openTextDocument({ language: 'mmlx', content: source });
		const edits = await vscode.commands.executeCommand<vscode.TextEdit[]>(
			'vscode.executeFormatDocumentProvider',
			document.uri,
			{ tabSize: 4, insertSpaces: true }
		);
		assert.ok(edits?.length);
		const workspaceEdit = new vscode.WorkspaceEdit();
		for (const edit of edits ?? []) {
			workspaceEdit.replace(document.uri, edit.range, edit.newText);
		}
		assert.ok(await vscode.workspace.applyEdit(workspaceEdit));
		const formatted = document.getText();
		assert.ok(formatted.startsWith('@7 = {'));
		assert.ok(formatted.includes('    /* AR  D1R D2R RR D1L  TL KS MUL DT1 DT2 AME */'));
		assert.ok(formatted.includes('    /* CON FL OP */'));
		assert.ok(formatted.includes('        31, 12,  4,  8,  6, 20, 1,  2,  3,  1,  0,'));
		assert.ok(!formatted.includes('old voice comments'));
		assert.ok(formatted.endsWith('A c4\n'));
	});

	test('activates the development extension and publishes diagnostics', async function () {
		this.timeout(30000);
		const extension = vscode.extensions.all.find(extension => extension.packageJSON.name === 'mmlx-lsp');
		assert.ok(extension, 'mmlx-lsp is not registered in the development host');
		await extension.activate();
		assert.ok(extension.isActive);
		const document = await vscode.workspace.openTextDocument({ language: 'mmlx', content: 'A [' });
		await waitForDiagnostics(document.uri, 1);
		const edit = new vscode.WorkspaceEdit();
		edit.replace(document.uri, new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length)), 'A c4');
		assert.ok(await vscode.workspace.applyEdit(edit));
		await waitForDiagnostics(document.uri, 0);
	});

	test('reports mapped playback errors and clears them for PCM banks', async function () {
		this.timeout(30000);
		const extension = vscode.extensions.all.find(extension => extension.packageJSON.name === 'mmlx-lsp');
		assert.ok(extension);
		await extension.activate();
		const document = await vscode.workspace.openTextDocument({ language: 'mmlx', content: 'A @42 c4' });
		await waitForDiagnostics(document.uri, 1);
		const diagnostic = vscode.languages.getDiagnostics(document.uri).find(item => item.source === 'mmlx');
		assert.ok(diagnostic);
		assert.ok(diagnostic.message.includes('missing tone for voice 42'));
		assert.strictEqual(diagnostic.code, 'mmlx.mdx.playback');
		assert.ok(diagnostic.range.isEqual(new vscode.Range(0, 6, 0, 8)));
		const edit = new vscode.WorkspaceEdit();
		edit.replace(document.uri, new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length)), 'P @2 c4');
		assert.ok(await vscode.workspace.applyEdit(edit));
		await waitForDiagnostics(document.uri, 0);
	});

	test('provides AST semantic tokens and updates them after an edit', async function () {
		this.timeout(30000);
		const extension = vscode.extensions.all.find(extension => extension.packageJSON.name === 'mmlx-lsp');
		assert.ok(extension);
		await extension.activate();
		const document = await vscode.workspace.openTextDocument({ language: 'mmlx', content: 'A t120 c4 r8' });
		const legend = await vscode.commands.executeCommand<vscode.SemanticTokensLegend>(
			'vscode.provideDocumentSemanticTokensLegend', document.uri);
		assert.ok(legend);
		assert.strictEqual(legend.tokenTypes[1], 'mmlxNote');
		const noteType = extension.packageJSON.contributes.semanticTokenTypes.find((type: { id: string }) => type.id === 'mmlxNote');
		assert.ok(noteType);
		assert.strictEqual(noteType.superType, undefined);
		assert.deepStrictEqual(extension.packageJSON.contributes.semanticTokenScopes[0].scopes.mmlxNote, ['meta.note.mmlx']);
		const tokens = await vscode.commands.executeCommand<vscode.SemanticTokens>(
			'vscode.provideDocumentSemanticTokens', document.uri);
		assert.ok(tokens);
		assert.strictEqual(tokens.data.length, 30);
		assert.deepStrictEqual(Array.from(tokens.data).filter((_, index) => index % 5 === 3), [0, 2, 1, 2, 6, 2]);
		const edit = new vscode.WorkspaceEdit();
		edit.replace(document.uri, new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length)), 'A d8');
		assert.ok(await vscode.workspace.applyEdit(edit));
		const updated = await vscode.commands.executeCommand<vscode.SemanticTokens>(
			'vscode.provideDocumentSemanticTokens', document.uri);
		assert.ok(updated);
		assert.deepStrictEqual(Array.from(updated.data), [0, 2, 1, 1, 0, 0, 1, 1, 2, 0]);
	});

	test('provides documented control-command snippets and replaces the prefix', async function () {
		this.timeout(30000);
		const extension = vscode.extensions.all.find(extension => extension.packageJSON.name === 'mmlx-lsp');
		assert.ok(extension);
		await extension.activate();
		const document = await vscode.workspace.openTextDocument({ language: 'mmlx', content: 'A @' });
		const result = await vscode.commands.executeCommand<vscode.CompletionList>(
			'vscode.executeCompletionItemProvider', document.uri, new vscode.Position(0, 3), '@');
		assert.ok(result);
		const gate = result.items.find(item => item.label === '@q(ゲート値)');
		assert.ok(gate);
		assert.strictEqual(gate.kind, vscode.CompletionItemKind.Function);
		assert.strictEqual(gate.filterText, '@q');
		assert.ok(gate.insertText instanceof vscode.SnippetString);
		assert.strictEqual(gate.insertText.value, '@q${1:1}');
		assert.ok(gate.range instanceof vscode.Range);
		assert.ok(gate.range.isEqual(new vscode.Range(0, 2, 0, 3)));
		assert.ok(gate.documentation instanceof vscode.MarkdownString);
		assert.ok(gate.documentation.value.includes('キーオフ時刻を指定します。'));
		assert.ok(gate.documentation.value.includes('256 - N'));
		assert.strictEqual(gate.command?.command, 'editor.action.triggerParameterHints');
		const editor = await vscode.window.showTextDocument(document);
		assert.ok(await editor.insertSnippet(gate.insertText, gate.range));
		assert.strictEqual(document.getText(), 'A @q1');
		const separator = new vscode.WorkspaceEdit();
		separator.insert(document.uri, document.positionAt(document.getText().length), ' ');
		assert.ok(await vscode.workspace.applyEdit(separator));
		const all = await vscode.commands.executeCommand<vscode.CompletionList>(
			'vscode.executeCompletionItemProvider', document.uri, new vscode.Position(0, 6));
		assert.ok(all);
		const pan = all.items.find(item => item.label === 'p(パン)');
		assert.ok(pan?.documentation instanceof vscode.MarkdownString);
		assert.ok(pan.documentation.value.includes('1 は FM で右・PCM で左'));
		assert.strictEqual(all.items.find(item => item.label === '[')?.kind, vscode.CompletionItemKind.Operator);
		const lfoDocument = await vscode.workspace.openTextDocument({ language: 'mmlx', content: 'A MP' });
		const lfo = await vscode.commands.executeCommand<vscode.CompletionList>(
			'vscode.executeCompletionItemProvider', lfoDocument.uri, new vscode.Position(0, 4));
		assert.ok(lfo);
		assert.deepStrictEqual(lfo.items.map(item => item.label).sort(), ['MP(波形, 周期, 深さ)', 'MPOF()', 'MPON()']);
		assert.ok(lfo.items.every(item => item.kind === vscode.CompletionItemKind.Function));
		const pendingHint = await vscode.commands.executeCommand<vscode.SignatureHelp>(
			'vscode.executeSignatureHelpProvider', lfoDocument.uri, new vscode.Position(0, 4));
		assert.ok(!pendingHint || pendingHint.signatures.length === 0);
		const comment = await vscode.workspace.openTextDocument({ language: 'mmlx', content: 'A /* @' });
		const suppressed = await vscode.commands.executeCommand<vscode.CompletionList>(
			'vscode.executeCompletionItemProvider', comment.uri, new vscode.Position(0, 6));
		assert.ok(!(suppressed?.items ?? []).some(item => item.command?.command === 'editor.action.triggerParameterHints'));
	});

	test('inserts the voice definition template with an editable voice number', async function () {
		this.timeout(30000);
		const extension = vscode.extensions.all.find(extension => extension.packageJSON.name === 'mmlx-lsp');
		assert.ok(extension);
		await extension.activate();
		const document = await vscode.workspace.openTextDocument({ language: 'mmlx', content: '@' });
		await waitForDiagnostics(document.uri, 1);
		const result = await vscode.commands.executeCommand<vscode.CompletionList>(
			'vscode.executeCompletionItemProvider', document.uri, new vscode.Position(0, 1), '@');
		const voice = result?.items.find(item => item.label === '@ 音色定義');
		assert.ok(voice);
		assert.strictEqual(voice.kind, vscode.CompletionItemKind.Snippet);
		assert.strictEqual(voice.keepWhitespace, true);
		assert.ok(voice.insertText instanceof vscode.SnippetString);
		assert.ok(voice.range instanceof vscode.Range);
		assert.ok(voice.range.isEqual(new vscode.Range(0, 0, 0, 1)));
		const editor = await vscode.window.showTextDocument(document);
		assert.ok(await editor.insertSnippet(voice.insertText, voice.range, {
			undoStopBefore: true,
			undoStopAfter: true,
			keepWhitespace: voice.keepWhitespace,
		}));
		const expected = [
			'@1 = {',
			'    /* AR  D1R D2R RR D1L TL  KS MUL DT1 DT2 AME */',
			'       28, 4,  0,  5, 1,  37, 2, 1,  7,  0,  0,',
			'       22, 9,  1,  2, 1,  47, 2, 12, 0,  0,  0,',
			'       29, 4,  3,  6, 1,  37, 1, 3,  3,  0,  0,',
			'       15, 7,  0,  5, 10,  0, 2, 1,  0,  0,  1,',
			'    /* CON FL OP */',
			'       2,  7, 15',
			'}',
		];
		assert.strictEqual(voice.insertText.value, expected.join('\n').replace('@1', '@${1:1}') + '$0');
		assert.deepStrictEqual(document.getText().split('\n').map(line => line.trimStart()),
			expected.map(line => line.trimStart()));
		assert.strictEqual(document.getText(editor.selection), '1');
		await vscode.commands.executeCommand('type', { text: '7' });
		assert.ok(document.getText().startsWith('@7 = {'));
		await vscode.commands.executeCommand('jumpToNextSnippetPlaceholder');
		assert.ok(editor.selection.active.isEqual(document.positionAt(document.getText().length)));
		await waitForDiagnostics(document.uri, 0);
	});

	test('enables documentation controls and supplies the full tempo description', async function () {
		this.timeout(30000);
		const extension = vscode.extensions.all.find(extension => extension.packageJSON.name === 'mmlx-lsp');
		assert.ok(extension);
		await extension.activate();
		const document = await vscode.workspace.openTextDocument({ language: 'mmlx', content: 'A ' });
		const configuration = vscode.workspace.getConfiguration('editor', document);
		assert.strictEqual(configuration.get<boolean>('suggest.showStatusBar'), true);
		const result = await vscode.commands.executeCommand<vscode.CompletionList>(
			'vscode.executeCompletionItemProvider', document.uri, new vscode.Position(0, 2));
		const tempo = result?.items.find(item => item.label === 't(BPM)');
		assert.ok(tempo);
		assert.strictEqual(tempo.kind, vscode.CompletionItemKind.Function);
		assert.strictEqual(tempo.filterText, 't');
		assert.strictEqual(tempo.detail, 't<19..4882 BPM>');
		assert.ok(tempo.documentation instanceof vscode.MarkdownString);
		assert.ok(tempo.documentation.value.includes('テンポを BPM で指定します。'));
		assert.ok(tempo.documentation.value.includes('全トラック共通のテンポとして適用されます。'));
	});

	test('provides argument hints without competing command completions while entering arguments', async function () {
		this.timeout(30000);
		const extension = vscode.extensions.all.find(extension => extension.packageJSON.name === 'mmlx-lsp');
		assert.ok(extension);
		await extension.activate();
		const document = await vscode.workspace.openTextDocument({ language: 'mmlx', content: 'A t' });
		const editor = await vscode.window.showTextDocument(document);
		for (const [source, label, parameter] of [
			['A t', 't(BPM)', 0],
			['A @q', '@q(ゲート値)', 0],
			['A @q123', '@q(ゲート値)', 0],
			['A [c4]2', '](回数)', 0],
			['A MP0,', 'MP(波形, 周期, 深さ)', 1],
			['A MP0,16,', 'MP(波形, 周期, 深さ)', 2],
			['A MH0,128,', 'MH(波形, LFRQ, PMD, AMD, PMS, AMS, キー同期)', 2],
		] as const) {
			const edit = new vscode.WorkspaceEdit();
			edit.replace(document.uri, new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length)), source);
			assert.ok(await vscode.workspace.applyEdit(edit));
			const position = document.positionAt(source.length);
			editor.selection = new vscode.Selection(position, position);
			const help = await vscode.commands.executeCommand<vscode.SignatureHelp>(
				'vscode.executeSignatureHelpProvider', document.uri, document.positionAt(source.length));
			assert.ok(help);
			assert.strictEqual(help.activeParameter, parameter);
			assert.strictEqual(help.signatures[0].label, label);
			assert.ok(help.signatures[0].documentation instanceof vscode.MarkdownString);
			const description = help.signatures[0].documentation.value.split('\n\n')[1];
			assert.ok(description?.trim(), `Missing command description for ${label}`);
			const completions = await vscode.commands.executeCommand<vscode.CompletionList>(
				'vscode.executeCompletionItemProvider', document.uri, document.positionAt(source.length));
			assert.ok(!(completions?.items ?? []).some(item => item.command?.command === 'editor.action.triggerParameterHints'));
			if (source === 'A MP0,') {
				assert.deepStrictEqual(help.signatures[0].parameters[1].label, [7, 9]);
			}
		}
		for (const source of ['A [c4]2 ', 'A t120 ', 'A @q123 ', 'A MP0,16,1 ', 'A MP0,16,1 c4', 'A MP0, /* comment', 'A MPON']) {
			const edit = new vscode.WorkspaceEdit();
			edit.replace(document.uri, new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length)), source);
			assert.ok(await vscode.workspace.applyEdit(edit));
			const help = await vscode.commands.executeCommand<vscode.SignatureHelp>(
				'vscode.executeSignatureHelpProvider', document.uri, document.positionAt(source.length));
			assert.ok(!help || help.signatures.length === 0);
		}
		for (const source of ['A MP0, ', 'A MP0,16, ', 'A D- ', 'A t ']) {
			const edit = new vscode.WorkspaceEdit();
			edit.replace(document.uri, new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length)), source);
			assert.ok(await vscode.workspace.applyEdit(edit));
			const help = await vscode.commands.executeCommand<vscode.SignatureHelp>(
				'vscode.executeSignatureHelpProvider', document.uri, document.positionAt(source.length));
			assert.ok(help?.signatures.length, source);
		}
	});

	test('switches completion and argument hints between English and Japanese', async function () {
		this.timeout(30000);
		const extension = vscode.extensions.all.find(extension => extension.packageJSON.name === 'mmlx-lsp');
		assert.ok(extension);
		await extension.activate();
		const configuration = vscode.workspace.getConfiguration('mmlx');
		const previous = configuration.inspect<string>('language')?.workspaceValue;
		const document = await vscode.workspace.openTextDocument({ language: 'mmlx', content: 'A MP' });
		try {
			await configuration.update('language', 'en', vscode.ConfigurationTarget.Workspace);
			await vscode.commands.executeCommand('mmlx.restartLanguageServer');
			const completions = await vscode.commands.executeCommand<vscode.CompletionList>(
				'vscode.executeCompletionItemProvider', document.uri, new vscode.Position(0, 4));
			const pitch = completions?.items.find(item => item.filterText === 'MP');
			assert.ok(pitch);
			assert.strictEqual(pitch.label, 'MP(waveform, period, depth)');
			assert.ok(pitch.documentation instanceof vscode.MarkdownString);
			assert.ok(pitch.documentation.value.includes('software pitch LFO'));
			assert.ok(pitch.insertText instanceof vscode.SnippetString);
			assert.strictEqual(pitch.insertText.value, 'MP${1:0},${2:16},${3:1}');
			const edit = new vscode.WorkspaceEdit();
			edit.insert(document.uri, new vscode.Position(0, 4), '0,');
			assert.ok(await vscode.workspace.applyEdit(edit));
			const help = await vscode.commands.executeCommand<vscode.SignatureHelp>(
				'vscode.executeSignatureHelpProvider', document.uri, new vscode.Position(0, 6));
			assert.ok(help);
			assert.strictEqual(help.signatures[0].label, 'MP(waveform, period, depth)');
			assert.strictEqual(help.activeParameter, 1);
			assert.deepStrictEqual(help.signatures[0].parameters[1].label, [13, 19]);
		} finally {
			await configuration.update('language', previous, vscode.ConfigurationTarget.Workspace);
			await vscode.commands.executeCommand('mmlx.restartLanguageServer');
		}
		const restored = await vscode.commands.executeCommand<vscode.SignatureHelp>(
			'vscode.executeSignatureHelpProvider', document.uri, new vscode.Position(0, 6));
		assert.ok(restored);
		assert.strictEqual(restored.signatures[0].label, 'MP(波形, 周期, 深さ)');
		assert.deepStrictEqual(restored.signatures[0].parameters[1].label, [7, 9]);
	});

	suite('build tasks', () => {
		let directory: vscode.Uri;
		let outputs: vscode.Uri[];
		setup(async () => {
			const folder = vscode.workspace.workspaceFolders?.[0];
			assert.ok(folder);
			directory = vscode.Uri.joinPath(folder.uri, `build-test-${Date.now()}`);
			outputs = [];
			await vscode.workspace.fs.createDirectory(directory);
		});
		teardown(async () => {
			await vscode.workspace.fs.delete(directory, { recursive: true });
			for (const output of outputs) {
				await vscode.workspace.fs.delete(output).then(undefined, () => undefined);
			}
		});

		test('discovers default and individual build tasks and commands', async () => {
			const available = await vscode.tasks.fetchTasks({ type: 'mmlx' });
			assert.deepStrictEqual(available.map(task => task.definition.format ?? 'default').sort(), ['default', 'mdx', 'vgm']);
			assert.ok(available.every(task => task.group?.id === vscode.TaskGroup.Build.id));
			const commands = await vscode.commands.getCommands();
			assert.ok(commands.includes('mmlx.build'));
			assert.ok(commands.includes('mmlx.buildMdx'));
			assert.ok(commands.includes('mmlx.buildVgm'));
			assert.ok(commands.includes('mmlx.buildPdx'));
		});

		test('builds a PDX from a saved manifest and relative mono WAV', async function () {
			this.timeout(60000);
			const manifest = vscode.Uri.joinPath(directory, 'drums.pdx.json');
			const wav = vscode.Uri.joinPath(directory, 'kick.wav');
			const output = vscode.Uri.joinPath(directory, 'drums.pdx');
			const samples = [-32768, -12000, 0, 12000, 32767];
			const dataSize = samples.length * 2;
			const wavBytes = Buffer.alloc(44 + dataSize);
			wavBytes.write('RIFF', 0);
			wavBytes.writeUInt32LE(36 + dataSize, 4);
			wavBytes.write('WAVEfmt ', 8);
			wavBytes.writeUInt32LE(16, 16);
			wavBytes.writeUInt16LE(1, 20);
			wavBytes.writeUInt16LE(1, 22);
			wavBytes.writeUInt32LE(15625, 24);
			wavBytes.writeUInt32LE(31250, 28);
			wavBytes.writeUInt16LE(2, 32);
			wavBytes.writeUInt16LE(16, 34);
			wavBytes.write('data', 36);
			wavBytes.writeUInt32LE(dataSize, 40);
			samples.forEach((sample, index) => wavBytes.writeInt16LE(sample, 44 + index * 2));
			await vscode.workspace.fs.writeFile(wav, wavBytes);
			await vscode.workspace.fs.writeFile(manifest, new TextEncoder().encode(JSON.stringify({
				version: 1, lzCompressed: true,
				samples: [{ bank: 1, voiceNo: 3, wav: 'kick.wav' }]
			})));

			const document = await vscode.workspace.openTextDocument(manifest);
			await vscode.window.showTextDocument(document);
			const observer = observeBuilds(manifest);
			try {
				await vscode.commands.executeCommand('mmlx.buildPdx');
				await observer.waitFor(1);
				assert.deepStrictEqual(observer.exits, [0], JSON.stringify({
					definitions: observer.definitions,
					diagnostics: vscode.languages.getDiagnostics(manifest).map(diagnostic => diagnostic.message)
				}));
			} finally { observer.dispose(); }
			const pdx = await vscode.workspace.fs.readFile(output);
			assert.ok(pdx.length > 0);
			assert.notDeepStrictEqual(Array.from(pdx), Array(pdx.length).fill(0));
		});

		suite('build on save', () => {
			let configuration: vscode.WorkspaceConfiguration;
			let previous: (boolean | string | undefined)[];
			const properties = ['build.onSave', 'build.format', 'build.outputDirectory'];
			setup(async () => {
				configuration = vscode.workspace.getConfiguration('mmlx', directory);
				previous = properties.map(property => configuration.inspect<boolean | string>(property)?.workspaceValue);
				await configuration.update('build.outputDirectory', vscode.Uri.joinPath(directory, 'generated').fsPath,
					vscode.ConfigurationTarget.Workspace);
			});
			teardown(async () => {
				for (const [index, property] of properties.entries()) {
					await configuration.update(property, previous[index], vscode.ConfigurationTarget.Workspace);
				}
			});

			test('does not build on save by default', async function () {
				this.timeout(60000);
				assert.strictEqual(configuration.get('build.onSave'), false);
				const input = vscode.Uri.joinPath(directory, 'disabled.mml');
				await vscode.workspace.fs.writeFile(input, new TextEncoder().encode('A r4'));
				const document = await vscode.workspace.openTextDocument(input);
				const observer = observeBuilds(input);
				try {
					await editSource(document, 'A r8');
					assert.ok(await document.save());
					await assert.rejects(observer.waitFor(1, 600), /Timed out/);
					assert.strictEqual(observer.started, 0);
				} finally { observer.dispose(); }
			});

			test('combines consecutive saves and uses configured formats and output directory', async function () {
				this.timeout(60000);
				await configuration.update('build.onSave', true, vscode.ConfigurationTarget.Workspace);
				await configuration.update('build.format', 'both', vscode.ConfigurationTarget.Workspace);
				const input = vscode.Uri.joinPath(directory, 'saved.mml');
				await vscode.workspace.fs.writeFile(input, new TextEncoder().encode('A r4'));
				const document = await vscode.workspace.openTextDocument(input);
				const observer = observeBuilds(input);
				try {
					for (const title of ['First save', 'Latest save']) {
						await editSource(document, `#title "${title}"\nA r4 L r4`);
						assert.ok(await document.save());
					}
					await observer.waitFor(1);
					await assert.rejects(observer.waitFor(2, 600), /Timed out/);
					assert.deepStrictEqual(observer.exits, [0]);
					const mdx = vscode.Uri.joinPath(directory, 'generated', 'saved.mdx');
					const vgm = vscode.Uri.joinPath(directory, 'generated', 'saved.vgm');
					assert.ok(Buffer.from(await vscode.workspace.fs.readFile(mdx)).includes(Buffer.from('Latest save')));
					const previousVgm = await vscode.workspace.fs.readFile(vgm);
					await configuration.update('build.format', 'mdx', vscode.ConfigurationTarget.Workspace);
					await editSource(document, '#title "MDX only"\nA r8');
					assert.ok(await document.save());
					await observer.waitFor(2);
					assert.ok(Buffer.from(await vscode.workspace.fs.readFile(mdx)).includes(Buffer.from('MDX only')));
					assert.deepStrictEqual(await vscode.workspace.fs.readFile(vgm), previousVgm);
					assert.strictEqual(observer.maxActive, 1);
				} finally { observer.dispose(); }
			});

			test('builds the latest save after an active build finishes', async function () {
				this.timeout(60000);
				await configuration.update('build.onSave', true, vscode.ConfigurationTarget.Workspace);
				const input = vscode.Uri.joinPath(directory, 'queued.mml');
				await vscode.workspace.fs.writeFile(input, new TextEncoder().encode('A r4'));
				const document = await vscode.workspace.openTextDocument(input);
				const observer = observeBuilds(input);
				let subsequentSave: Promise<void> | undefined;
				const subscription = vscode.tasks.onDidStartTask(event => {
					if (event.execution.task.definition.input === input.toString() && !subsequentSave) {
						subsequentSave = (async () => {
							await editSource(document, '#title "Queued save"\nA r8');
							assert.ok(await document.save());
						})();
					}
				});
				try {
					await editSource(document, '#title "Initial save"\nA r4');
					assert.ok(await document.save());
					await observer.waitFor(2);
					await subsequentSave;
					assert.deepStrictEqual(observer.exits, [0, 0]);
					assert.strictEqual(observer.maxActive, 1);
					assert.ok(Buffer.from(await vscode.workspace.fs.readFile(vscode.Uri.joinPath(directory,
						'generated', 'queued.mdx'))).includes(Buffer.from('Queued save')));
				} finally { subscription.dispose(); observer.dispose(); }
			});

			test('does not duplicate a manual build that saves a modified document', async function () {
				this.timeout(60000);
				await configuration.update('build.onSave', true, vscode.ConfigurationTarget.Workspace);
				const input = vscode.Uri.joinPath(directory, 'manual.mml');
				await vscode.workspace.fs.writeFile(input, new TextEncoder().encode('A r4'));
				const document = await vscode.workspace.openTextDocument(input);
				await vscode.window.showTextDocument(document);
				const observer = observeBuilds(input);
				try {
					await editSource(document, 'A r8');
					assert.strictEqual(await runBuildTask({ type: 'mmlx', input: input.fsPath, format: 'mdx' }), 0);
					await observer.waitFor(1);
					await assert.rejects(observer.waitFor(2, 600), /Timed out/);
					assert.strictEqual(observer.started, 1);
				} finally { observer.dispose(); }
			});
		});

		test('refreshes Explorer and reports compiler-style build progress', async function () {
			this.timeout(60000);
			assert.ok((await vscode.commands.getCommands()).includes('workbench.files.action.refreshFilesExplorer'));
			const input = vscode.Uri.joinPath(directory, 'song.mml');
			const output = vscode.Uri.joinPath(directory, 'generated', 'song.mdx');
			await vscode.workspace.fs.writeFile(input, new TextEncoder().encode('A r1 L r1'));
			const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(directory, '**/*.mdx'));
			let timeout: ReturnType<typeof setTimeout> | undefined;
			let subscription: vscode.Disposable | undefined;
			try {
				const created = new Promise<void>((resolve, reject) => {
					timeout = setTimeout(() => reject(new Error('No output file notification received')), 10000);
					subscription = watcher.onDidCreate(uri => {
						if (uri.toString() === output.toString()) { resolve(); }
					});
				});
				const result = await runBuildTerminal({ type: 'mmlx', input: input.fsPath,
					output: output.fsPath, format: 'both' });
				await created;
				assert.strictEqual(result.code, 0);
				assert.ok(result.output.includes('\x1b[1;32m'));
				assert.ok(result.output.includes('Compiling'));
				assert.ok(result.output.includes('Emitting'));
				assert.ok(result.output.includes('Converting'));
				assert.ok(result.output.includes('VGM [native loop]'));
				assert.strictEqual((result.output.match(/Writing/g) ?? []).length, 2);
				assert.match(result.output, /Finished\x1b\[0m 2 output file\(s\) in \d+\.\d{2}s/);
				assert.ok(!result.output.includes('Warning'));
				assert.ok(!result.output.replace(/\r\n/g, '').includes('\n'));
			} finally {
				clearTimeout(timeout);
				subscription?.dispose();
				watcher.dispose();
			}
		});

		test('reports compiler-style failures and cancellation without a success message', async function () {
			this.timeout(60000);
			const input = vscode.Uri.joinPath(directory, 'invalid.mml');
			const output = vscode.Uri.joinPath(directory, 'invalid.vgm');
			await vscode.workspace.fs.writeFile(input, new TextEncoder().encode('A @42 c4'));
			const failed = await runBuildTerminal({ type: 'mmlx', input: input.fsPath,
				output: output.fsPath, format: 'vgm' });
			assert.strictEqual(failed.code, 1);
			assert.ok(failed.output.includes('\x1b[1;31m'));
			assert.ok(failed.output.includes(`${input.fsPath}:1:7: \x1b[1;31merror\x1b[0m: missing tone for voice 42`));
			assert.ok(failed.output.includes('Failed'));
			assert.ok(!failed.output.includes('Finished'));
			const canceled = await runBuildTerminal({ type: 'mmlx', input: input.fsPath,
				output: output.fsPath, format: 'vgm' }, true);
			assert.strictEqual(canceled.code, 130);
			assert.ok(canceled.output.includes('\x1b[1;33m'));
			assert.ok(canceled.output.includes('Canceled'));
			assert.ok(!canceled.output.includes('Finished'));
		});

		test('opens terminal error links at the mapped source range', async function () {
			this.timeout(60000);
			const input = vscode.Uri.joinPath(directory, 'song with spaces.mml');
			const output = vscode.Uri.joinPath(directory, 'song.vgm');
			const source = 'A r4\r\nA /* \u{1f600} */ @42 c4';
			await vscode.workspace.fs.writeFile(input, new TextEncoder().encode(source));
			const document = await vscode.workspace.openTextDocument(input);
			const offset = source.indexOf('c4');
			const expected = new vscode.Range(document.positionAt(offset), document.positionAt(offset + 2));
			const result = await runBuildTerminal({ type: 'mmlx', input: input.fsPath,
				output: output.fsPath, format: 'vgm' });
			assert.strictEqual(result.code, 1);
			assert.strictEqual(result.links.length, 1);
			const link = result.links[0];
			assert.strictEqual(link.uri.toString(), input.toString());
			assert.ok(link.range.isEqual(expected));
			assert.strictEqual(link.startIndex, 0);
			assert.strictEqual(link.length, `${input.fsPath}:${expected.start.line + 1}:${expected.start.character + 1}`.length);
			await buildErrorLinkProvider.handleTerminalLink(link);
			assert.strictEqual(vscode.window.activeTextEditor?.document.uri.toString(), input.toString());
			assert.ok(vscode.window.activeTextEditor?.selection.isEqual(expected));
			let terminal: vscode.Terminal | undefined;
			const subscription = vscode.window.onDidOpenTerminal(opened => { terminal = opened; });
			try {
				assert.strictEqual(await runBuildTask({ type: 'mmlx', input: input.fsPath,
					output: output.fsPath, format: 'vgm' }), 1);
				assert.ok(terminal, 'No task terminal was opened');
				const line = result.output.replace(/\x1b\[[0-9;]*m/g, '').split('\r\n')
					.find(line => line.startsWith(`${input.fsPath}:`))!;
				const token = new vscode.CancellationTokenSource();
				try {
					const links = await buildErrorLinkProvider.provideTerminalLinks({ terminal, line }, token.token);
					assert.strictEqual(links?.length, 1, 'Task terminal did not expose its build-error link');
					const unrelated = await buildErrorLinkProvider.provideTerminalLinks({ terminal,
						line: 'Finished 2 output files' }, token.token);
					assert.deepStrictEqual(unrelated, []);
				} finally { token.dispose(); }
			} finally { subscription.dispose(); }
		});

		test('builds both MDX and VGM by default', async function () {
			this.timeout(60000);
			const folder = vscode.workspace.workspaceFolders![0];
			const name = path.posix.basename(directory.path);
			const input = vscode.Uri.joinPath(directory, `${name}.mml`);
			const mdx = vscode.Uri.joinPath(folder.uri, 'build', `${name}.mdx`);
			const vgm = vscode.Uri.joinPath(folder.uri, 'build', `${name}.vgm`);
			outputs.push(mdx, vgm);
			assert.strictEqual(vscode.workspace.getConfiguration('mmlx', input).get('build.format'), 'both');
			await vscode.workspace.fs.writeFile(input, new TextEncoder().encode('A r4 L r4'));
			assert.strictEqual(await runBuildTask({ type: 'mmlx', input: input.fsPath }), 0);
			assert.ok((await vscode.workspace.fs.readFile(mdx)).length > 0);
			const bytes = Buffer.from(await vscode.workspace.fs.readFile(vgm));
			assert.strictEqual(bytes.subarray(0, 4).toString(), 'Vgm ');
			assert.ok(bytes.readUInt32LE(0x1c) > 0);
		});

		test('uses the configured output format from the Build MDX command', async function () {
			this.timeout(60000);
			const input = vscode.Uri.joinPath(directory, 'panel-build.mml');
			const output = vscode.Uri.joinPath(directory, 'panel-build-output');
			await vscode.workspace.fs.writeFile(input, new TextEncoder().encode('A r4'));
			const configuration = vscode.workspace.getConfiguration('mmlx', input);
			const previousFormat = configuration.inspect<string>('build.format')?.workspaceValue;
			const previousDirectory = configuration.inspect<string>('build.outputDirectory')?.workspaceValue;
			const document = await vscode.workspace.openTextDocument(input);
			await vscode.window.showTextDocument(document);
			const observer = observeBuilds(input);
			try {
				await configuration.update('build.format', 'vgm', vscode.ConfigurationTarget.Workspace);
				await configuration.update('build.outputDirectory', output.fsPath, vscode.ConfigurationTarget.Workspace);
				await vscode.commands.executeCommand('mmlx.build');
				await observer.waitFor(1);
				assert.deepStrictEqual(observer.exits, [0]);
				assert.strictEqual((await vscode.workspace.fs.readFile(vscode.Uri.joinPath(output, 'panel-build.vgm')))
					.subarray(0, 4).toString(), 'Vgm ');
				await assert.rejects(async () => vscode.workspace.fs.stat(vscode.Uri.joinPath(output, 'panel-build.mdx')));
			} finally {
				observer.dispose();
				await configuration.update('build.format', previousFormat, vscode.ConfigurationTarget.Workspace);
				await configuration.update('build.outputDirectory', previousDirectory, vscode.ConfigurationTarget.Workspace);
			}
		});

		test('configures default formats and allows an explicit both-formats task', async function () {
			this.timeout(60000);
			const input = vscode.Uri.joinPath(directory, 'song.mml');
			await vscode.workspace.fs.writeFile(input, new TextEncoder().encode('A r4'));
			const configuration = vscode.workspace.getConfiguration('mmlx', input);
			const previousFormat = configuration.inspect<string>('build.format')?.workspaceValue;
			const previousDirectory = configuration.inspect<string>('build.outputDirectory')?.workspaceValue;
			try {
				for (const format of ['mdx', 'vgm']) {
					const destination = vscode.Uri.joinPath(directory, format);
					await configuration.update('build.format', format, vscode.ConfigurationTarget.Workspace);
					await configuration.update('build.outputDirectory', destination.fsPath, vscode.ConfigurationTarget.Workspace);
					assert.strictEqual(await runBuildTask({ type: 'mmlx', input: input.fsPath }), 0);
					assert.ok((await vscode.workspace.fs.readFile(vscode.Uri.joinPath(destination, `song.${format}`))).length > 0);
					await assert.rejects(async () => vscode.workspace.fs.stat(vscode.Uri.joinPath(destination,
						`song.${format === 'mdx' ? 'vgm' : 'mdx'}`)));
				}
				await configuration.update('build.format', 'mdx', vscode.ConfigurationTarget.Workspace);
				const output = vscode.Uri.joinPath(directory, 'both', 'song.vgm');
				assert.strictEqual(await runBuildTask({ type: 'mmlx', input: input.fsPath,
					format: 'both', output: output.fsPath }), 0);
				const mdx = vscode.Uri.joinPath(directory, 'both', 'song.mdx');
				assert.ok((await vscode.workspace.fs.readFile(mdx)).length > 0);
				assert.ok((await vscode.workspace.fs.readFile(output)).length > 0);
				await configuration.update('build.format', 'both', vscode.ConfigurationTarget.Workspace);
				const destination = vscode.Uri.joinPath(directory, 'from-mdx');
				await configuration.update('build.outputDirectory', destination.fsPath, vscode.ConfigurationTarget.Workspace);
				assert.strictEqual(await runBuildTask({ type: 'mmlx', input: mdx.fsPath }), 0);
				assert.ok((await vscode.workspace.fs.readFile(vscode.Uri.joinPath(destination, 'song.vgm'))).length > 0);
				await assert.rejects(async () => vscode.workspace.fs.stat(vscode.Uri.joinPath(destination, 'song.mdx')));
			} finally {
				await configuration.update('build.format', previousFormat, vscode.ConfigurationTarget.Workspace);
				await configuration.update('build.outputDirectory', previousDirectory, vscode.ConfigurationTarget.Workspace);
			}
		});

		test('uses configured VGM build options and lets task options override them', async function () {
			this.timeout(60000);
			const input = vscode.Uri.joinPath(directory, 'configured.mml');
			const output = vscode.Uri.joinPath(directory, 'configured.vgm');
			const pdx = vscode.Uri.joinPath(directory, 'drums.pdx');
			await vscode.workspace.fs.writeFile(input, new TextEncoder().encode('A r4 L r4'));
			await vscode.workspace.fs.writeFile(pdx, new Uint8Array(768));
			const configuration = vscode.workspace.getConfiguration('mmlx', input);
			const values = { pdx: 'configured-missing.pdx', adpcmMode: 'lpf', loopCount: 3, maxSeconds: 1 };
			const previous = Object.fromEntries(Object.keys(values).map(key =>
				[key, configuration.inspect(`build.${key}`)?.workspaceValue]));
			try {
				for (const [key, value] of Object.entries(values)) {
					await configuration.update(`build.${key}`, value, vscode.ConfigurationTarget.Workspace);
				}
				const definition = { type: 'mmlx' as const, input: input.fsPath, output: output.fsPath, format: 'vgm' as const };
				const legacy = await runBuildTerminal({ ...definition, maxTicks: 1 });
				assert.strictEqual(legacy.code, 1);
				assert.match(legacy.output, /maxTicks.*maxSeconds/);
				const settings = vscode.Uri.joinPath(vscode.workspace.workspaceFolders![0].uri, '.vscode', 'settings.json');
				const settingsBytes = await vscode.workspace.fs.readFile(settings);
				const waitForLegacySetting = async (value: number | undefined) => {
					for (let attempt = 0; attempt < 100; attempt++) {
						if (vscode.workspace.getConfiguration('mmlx', input).get('build.maxTicks') === value) { return; }
						await new Promise(resolve => setTimeout(resolve, 50));
					}
					throw new Error('Legacy setting change was not observed');
				};
				try {
					const text = new TextDecoder().decode(settingsBytes);
					await vscode.workspace.fs.writeFile(settings, new TextEncoder().encode(text.replace('{', '{\n  "mmlx.build.maxTicks": 1,')));
					await waitForLegacySetting(1);
					const legacySetting = await runBuildTerminal(definition);
					assert.strictEqual(legacySetting.code, 1);
					assert.match(legacySetting.output, /maxTicks.*maxSeconds/);
				} finally {
					await vscode.workspace.fs.writeFile(settings, settingsBytes);
					await waitForLegacySetting(undefined);
				}
				const missing = await runBuildTerminal(definition);
				assert.strictEqual(missing.code, 1);
				assert.ok(missing.output.includes('configured-missing.pdx'));
				const limited = await runBuildTerminal({ ...definition, pdx: pdx.fsPath });
				assert.strictEqual(limited.code, 1);
				assert.match(limited.output, /duration/i);
				const configured = await runBuildTerminal({ ...definition, pdx: pdx.fsPath, maxSeconds: 100000 });
				assert.strictEqual(configured.code, 0);
				assert.ok(configured.output.includes('VGM [3 playthrough(s)]'));
				const configuredBytes = Buffer.from(await vscode.workspace.fs.readFile(output));
				assert.strictEqual(configuredBytes.readUInt32LE(0x1c), 0);
				const explicit = await runBuildTerminal({ ...definition, pdx: pdx.fsPath,
					maxSeconds: 100000, loopCount: 1, adpcmMode: 'through' });
				assert.strictEqual(explicit.code, 0);
				assert.ok(explicit.output.includes('VGM [1 playthrough(s)]'));
				const explicitBytes = Buffer.from(await vscode.workspace.fs.readFile(output));
				assert.ok(configuredBytes.readUInt32LE(0x18) > explicitBytes.readUInt32LE(0x18));
			} finally {
				for (const [key, value] of Object.entries(previous)) {
					await configuration.update(`build.${key}`, value, vscode.ConfigurationTarget.Workspace);
				}
			}
		});

		test('preserves both existing outputs if VGM conversion fails', async function () {
			this.timeout(60000);
			const input = vscode.Uri.joinPath(directory, 'invalid.mml');
			const mdx = vscode.Uri.joinPath(directory, 'invalid.mdx');
			const vgm = vscode.Uri.joinPath(directory, 'invalid.vgm');
			await vscode.workspace.fs.writeFile(input, new TextEncoder().encode('A @42 c4'));
			await vscode.workspace.fs.writeFile(mdx, new TextEncoder().encode('existing MDX'));
			await vscode.workspace.fs.writeFile(vgm, new TextEncoder().encode('existing VGM'));
			assert.strictEqual(await runBuildTask({ type: 'mmlx', input: input.fsPath, output: mdx.fsPath }), 1);
			assert.strictEqual(new TextDecoder().decode(await vscode.workspace.fs.readFile(mdx)), 'existing MDX');
			assert.strictEqual(new TextDecoder().decode(await vscode.workspace.fs.readFile(vgm)), 'existing VGM');
			assert.ok((await vscode.workspace.fs.readDirectory(directory)).every(([name]) => !name.startsWith('.mmlx-')));
		});

		test('removes staged MDX output when canceled before VGM conversion', async function () {
			this.timeout(60000);
			const input = vscode.Uri.joinPath(directory, 'cancel.mml');
			const mdx = vscode.Uri.joinPath(directory, 'cancel.mdx');
			const vgm = vscode.Uri.joinPath(directory, 'cancel.vgm');
			await vscode.workspace.fs.writeFile(input, new TextEncoder().encode('A r4'));
			await vscode.workspace.fs.writeFile(mdx, new TextEncoder().encode('existing MDX'));
			await vscode.workspace.fs.writeFile(vgm, new TextEncoder().encode('existing VGM'));
			const result = await runBuildTerminal({ type: 'mmlx', input: input.fsPath,
				output: mdx.fsPath, format: 'both' }, data => data.includes('VGM ['));
			assert.strictEqual(result.code, 130, result.output);
			assert.ok(result.output.includes('Canceled'));
			const deadline = Date.now() + 5000;
			let entries = await vscode.workspace.fs.readDirectory(directory);
			while (entries.some(([name]) => name.startsWith('.mmlx-')) && Date.now() < deadline) {
				await new Promise(resolve => setTimeout(resolve, 10));
				entries = await vscode.workspace.fs.readDirectory(directory);
			}
			assert.ok(entries.every(([name]) => !name.startsWith('.mmlx-')));
			assert.strictEqual(new TextDecoder().decode(await vscode.workspace.fs.readFile(mdx)), 'existing MDX');
			assert.strictEqual(new TextDecoder().decode(await vscode.workspace.fs.readFile(vgm)), 'existing VGM');
		});

		test('builds MDX and converts it to VGM with the bundled WASM', async function () {
			this.timeout(60000);
			const folder = vscode.workspace.workspaceFolders![0];
			const name = path.posix.basename(directory.path);
			const input = vscode.Uri.joinPath(directory, `${name}.mml`);
			const mdx = vscode.Uri.joinPath(folder.uri, 'build', `${name}.mdx`);
			const vgm = vscode.Uri.joinPath(folder.uri, 'build', `${name}.vgm`);
			outputs.push(mdx, vgm);
			assert.strictEqual(vscode.workspace.getConfiguration('mmlx', input).get('build.outputDirectory'), 'build');
			await vscode.workspace.fs.writeFile(input, new TextEncoder().encode('#title "Build test"\nA r4 L r4'));
			assert.strictEqual(await runBuildTask({ type: 'mmlx', input: input.fsPath, format: 'mdx' }), 0);
			assert.ok((await vscode.workspace.fs.readFile(mdx)).length > 0);
			assert.strictEqual(await runBuildTask({ type: 'mmlx', input: mdx.fsPath, format: 'vgm' }), 0);
			const native = Buffer.from(await vscode.workspace.fs.readFile(vgm));
			assert.strictEqual(native.subarray(0, 4).toString(), 'Vgm ');
			assert.ok(native.readUInt32LE(0x1c) > 0);
			assert.ok(native.readUInt32LE(0x20) > 0);
			assert.strictEqual(await runBuildTask({ type: 'mmlx', input: mdx.fsPath,
				format: 'vgm', loopCount: 1 }), 0);
			const finite = Buffer.from(await vscode.workspace.fs.readFile(vgm));
			assert.strictEqual(finite.readUInt32LE(0x1c), 0);
			assert.strictEqual(finite.readUInt32LE(0x20), 0);
		});

		test('writes large output directly with the bundled WASM', async function () {
			this.timeout(60000);
			const input = vscode.Uri.joinPath(directory, 'large.mml');
			const output = vscode.Uri.joinPath(directory, 'large.vgm');
			const source = '#title "Large transfer"\nA t120 o4 ' + 'c64 r64 '.repeat(8192);
			await vscode.workspace.fs.writeFile(input, new TextEncoder().encode(source));
			const result = await runBuildTerminal({ type: 'mmlx', input: input.fsPath,
				output: output.fsPath, format: 'vgm' });
			assert.strictEqual(result.code, 0, result.output);
			const bytes = Buffer.from(await vscode.workspace.fs.readFile(output));
			assert.ok(bytes.length > 64 * 1024);
			assert.strictEqual(bytes.subarray(0, 4).toString(), 'Vgm ');
			assert.strictEqual(bytes.readUInt32LE(0x04) + 4, bytes.length);
			assert.ok((await vscode.workspace.fs.readDirectory(directory)).every(([name]) => !name.startsWith('.mmlx-')));
		});

		test('writes both outputs outside the workspace using a mounted output directory', async function () {
			this.timeout(60000);
			const input = vscode.Uri.joinPath(directory, 'external.mml');
			const external = vscode.Uri.joinPath(vscode.Uri.file(tmpdir()), `mmlx-output-${randomUUID()}`);
			const destination = vscode.Uri.joinPath(external, 'output with spaces #1');
			const output = vscode.Uri.joinPath(destination, 'external.vgm');
			assert.strictEqual(vscode.workspace.getWorkspaceFolder(destination), undefined);
			await vscode.workspace.fs.writeFile(input, new TextEncoder().encode('A r4 L r4'));
			try {
				const result = await runBuildTerminal({ type: 'mmlx', input: input.fsPath,
					output: output.toString(), format: 'both' });
				assert.strictEqual(result.code, 0, result.output);
				assert.ok((await vscode.workspace.fs.readFile(vscode.Uri.joinPath(destination, 'external.mdx'))).length > 0);
				assert.strictEqual(Buffer.from(await vscode.workspace.fs.readFile(output)).subarray(0, 4).toString(), 'Vgm ');
				assert.deepStrictEqual((await vscode.workspace.fs.readDirectory(destination)).map(([name]) => name).sort(),
					['external.mdx', 'external.vgm']);
			} finally {
				await vscode.workspace.fs.delete(external, { recursive: true });
			}
		});

		test('configures relative and absolute output directories with task output taking precedence', async function () {
			this.timeout(60000);
			const folder = vscode.workspace.workspaceFolders![0];
			const input = vscode.Uri.joinPath(directory, 'configured.mml');
			const configuration = vscode.workspace.getConfiguration('mmlx', input);
			const previous = configuration.inspect<string>('build.outputDirectory')?.workspaceValue;
			await vscode.workspace.fs.writeFile(input, new TextEncoder().encode('A r4'));
			try {
				const relative = path.posix.relative(folder.uri.path, vscode.Uri.joinPath(directory, 'custom').path);
				await configuration.update('build.outputDirectory', relative, vscode.ConfigurationTarget.Workspace);
				assert.strictEqual(await runBuildTask({ type: 'mmlx', input: input.fsPath, format: 'mdx' }), 0);
				assert.ok((await vscode.workspace.fs.readFile(vscode.Uri.joinPath(directory, 'custom', 'configured.mdx'))).length > 0);
				await configuration.update('build.outputDirectory', vscode.Uri.joinPath(directory, 'absolute').fsPath,
					vscode.ConfigurationTarget.Workspace);
				assert.strictEqual(await runBuildTask({ type: 'mmlx', input: input.fsPath, format: 'mdx' }), 0);
				assert.ok((await vscode.workspace.fs.readFile(vscode.Uri.joinPath(directory, 'absolute', 'configured.mdx'))).length > 0);
				const explicit = vscode.Uri.joinPath(directory, 'explicit.mdx');
				assert.strictEqual(await runBuildTask({ type: 'mmlx', input: input.fsPath,
					output: explicit.fsPath, format: 'mdx' }), 0);
				assert.ok((await vscode.workspace.fs.readFile(explicit)).length > 0);
			} finally {
				await configuration.update('build.outputDirectory', previous, vscode.ConfigurationTarget.Workspace);
			}
		});

		test('resolves active-file variables and builds the edited MML file', async function () {
			this.timeout(60000);
			const input = vscode.Uri.joinPath(directory, 'buffer.mml');
			const output = vscode.Uri.joinPath(directory, 'buffer.mdx');
			await vscode.workspace.fs.writeFile(input, new TextEncoder().encode('A r4'));
			const document = await vscode.workspace.openTextDocument(input);
			await vscode.window.showTextDocument(document);
			const edit = new vscode.WorkspaceEdit();
			edit.replace(document.uri, new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length)),
				'#title "Editor buffer"\nA r8');
			assert.ok(await vscode.workspace.applyEdit(edit));
			try {
				assert.strictEqual(await runBuildTask({ type: 'mmlx', input: '${file}',
					output: '${fileDirname}/${fileBasenameNoExtension}.mdx', format: 'mdx' }), 0);
				assert.ok(Buffer.from(await vscode.workspace.fs.readFile(output)).includes(Buffer.from('Editor buffer')));
				assert.strictEqual(new TextDecoder().decode(await vscode.workspace.fs.readFile(input)), document.getText());
			} finally {
				await vscode.commands.executeCommand('workbench.action.files.revert');
			}
		});

		test('builds VGM directly and resolves a case-insensitive PDX name', async function () {
			this.timeout(60000);
			const input = vscode.Uri.joinPath(directory, 'song.mml');
			const output = vscode.Uri.joinPath(directory, 'output', 'song.vgm');
			await vscode.workspace.fs.writeFile(input, new TextEncoder().encode('#pcmfile "Drums"\nA r4'));
			await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(directory, 'drums.PDX'), new Uint8Array(768));
			assert.strictEqual(await runBuildTask({ type: 'mmlx', input: input.fsPath,
				output: output.fsPath, format: 'vgm', adpcmMode: 'lpf', loopCount: 1 }), 0);
			assert.strictEqual(new TextDecoder().decode((await vscode.workspace.fs.readFile(output)).slice(0, 4)), 'Vgm ');
		});

		test('reports build diagnostics without overwriting an existing output', async function () {
			this.timeout(60000);
			const input = vscode.Uri.joinPath(directory, 'invalid.mml');
			const output = vscode.Uri.joinPath(directory, 'invalid.vgm');
			await vscode.workspace.fs.writeFile(input, new TextEncoder().encode('A @42 c4'));
			await vscode.workspace.fs.writeFile(output, new TextEncoder().encode('existing output'));
			assert.strictEqual(await runBuildTask({ type: 'mmlx', input: input.fsPath,
				output: output.fsPath, format: 'vgm' }), 1);
			assert.strictEqual(new TextDecoder().decode(await vscode.workspace.fs.readFile(output)), 'existing output');
			const diagnostic = vscode.languages.getDiagnostics(input).find(item => item.source === 'mmlx build');
			assert.ok(diagnostic);
			assert.ok(diagnostic.message.includes('missing tone for voice 42'));
			assert.ok(diagnostic.range.isEqual(new vscode.Range(0, 6, 0, 8)));
		});

		test('rejects output paths that overwrite the source', async function () {
			this.timeout(60000);
			const input = vscode.Uri.joinPath(directory, 'song.mml');
			await vscode.workspace.fs.writeFile(input, new TextEncoder().encode('A r4'));
			assert.strictEqual(await runBuildTask({ type: 'mmlx', input: input.fsPath,
				output: input.fsPath, format: 'mdx' }), 1);
			assert.strictEqual(new TextDecoder().decode(await vscode.workspace.fs.readFile(input)), 'A r4');
		});

		test('cancels a build without writing output', async function () {
			this.timeout(60000);
			const input = vscode.Uri.joinPath(directory, 'long.mml');
			const output = vscode.Uri.joinPath(directory, 'long.vgm');
			await vscode.workspace.fs.writeFile(input, new TextEncoder().encode('A [[r1]255]255'));
			assert.notStrictEqual(await runBuildTask({ type: 'mmlx', input: input.fsPath,
				output: output.fsPath, format: 'vgm', maxSeconds: 4294967295 }, true), 0);
			await assert.rejects(async () => vscode.workspace.fs.stat(output));
		});
	});
});
