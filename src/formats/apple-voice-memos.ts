import { normalizePath, Notice, Platform, Setting, TFile, TFolder, moment } from 'obsidian';
import { ImportContext } from '../main';
import { fsPromises, nodeBufferToArrayBuffer, os, parseFilePath, path } from '../filesystem';
import { extractErrorMessage, sanitizeFileName } from '../util';
import { FormatImporter } from '../format-importer';
import SQLiteTag from './apple-notes/sqlite/index';
import { SQLiteTagSpawned } from './apple-notes/models';

const { execFile } = require('child_process') as typeof import('child_process');

const VM_FOLDER_PATH = 'Library/Group Containers/group.com.apple.VoiceMemos.shared';
const VM_DB = 'CloudRecordings.db';
/** Apple CoreTime epoch offset: seconds between 1970-01-01 and 2001-01-01. */
const CORETIME_OFFSET = 978307200;

export class AppleVoiceMemosImporter extends FormatImporter {
	ctx: ImportContext;
	rootFolder: TFolder;
	database: SQLiteTagSpawned;
	dataPath: string;
	recordingsPath: string;

	titleFormat: string = 'YYYY-MM-DD - {title}';
	convertQta: boolean = false;

	init(): void {
		if (!Platform.isMacOS || !Platform.isDesktop) {
			this.modal.contentEl.createEl('p', {
				text:
					'Due to platform limitations, Apple Voice Memos cannot be exported from this device.' +
					' Open your vault on a Mac to export from Apple Voice Memos.'
			});

			this.notAvailable = true;
			return;
		}

		this.addOutputLocationSetting('Apple Voice Memos');

		new Setting(this.modal.contentEl)
			.setName('Note title format')
			.setDesc(
				'Format for note titles. Use moment.js tokens (YYYY, MM, DD, etc.) for the date.' +
				' Use {title} for the memo name. Leave blank to use just the memo name.'
			)
			.addText(t => t
				.setValue(this.titleFormat)
				.setPlaceholder('YYYY-MM-DD - {title}')
				.onChange(async v => this.titleFormat = v)
			);

		new Setting(this.modal.contentEl)
			.setName('Convert .qta to .m4a during import')
			.setDesc(
				'Newer Voice Memos use the .qta format which Obsidian cannot play.' +
				' Enable this to automatically convert them to .m4a using macOS built-in tools.'
			)
			.addToggle(toggle => {
				toggle.setValue(false);
				toggle.onChange(v => this.convertQta = v);
			});
	}

	async getDatabase(): Promise<SQLiteTagSpawned | null> {
		this.dataPath = path.join(os.homedir(), VM_FOLDER_PATH, 'Recordings');

		const names = window.electron.remote.dialog.showOpenDialogSync({
			defaultPath: this.dataPath,
			properties: ['openDirectory'],
			message: 'Select the "Recordings" folder inside "group.com.apple.VoiceMemos.shared" to allow Obsidian to read Voice Memos data.'
		});

		if (!names || names.length === 0) {
			new Notice('Data import cancelled.');
			return null;
		}

		// Accept whatever folder the user selected — the dialog grants access to it
		this.recordingsPath = names[0];
		const originalDB = path.join(this.recordingsPath, VM_DB);
		const clonedDB = path.join(os.tmpdir(), 'VoiceMemos-' + VM_DB);

		try {
			await fsPromises.copyFile(originalDB, clonedDB);
		}
		catch (e) {
			console.error('[Voice Memos] Failed to copy DB:', e);
			new Notice('Failed to copy Voice Memos database: ' + extractErrorMessage(e));
			return null;
		}

		// Verify the copy succeeded (not 0 bytes)
		const stat = await fsPromises.stat(clonedDB);
		if (stat.size === 0) {
			new Notice('Failed to copy Voice Memos database. The file may be locked or inaccessible.');
			return null;
		}

		// Copy WAL files if they exist (for consistent reads)
		for (const suffix of ['-shm', '-wal']) {
			try {
				await fsPromises.copyFile(originalDB + suffix, clonedDB + suffix);
			}
			catch {
				// WAL files may not exist; that's fine
			}
		}

		//@ts-ignore
		return new SQLiteTag(clonedDB, { readonly: true, persistent: true });
	}

	async import(ctx: ImportContext): Promise<void> {
		this.ctx = ctx;
		this.rootFolder = await this.getOutputFolder() as TFolder;

		if (!this.rootFolder) {
			new Notice('Please select a location to export to.');
			return;
		}

		this.database = await this.getDatabase() as SQLiteTagSpawned;
		if (!this.database) return;

		try {
			await this.runImport();
		}
		catch (e) {
			console.error('[Voice Memos] Import error:', e);
			new Notice('Voice Memos import failed: ' + extractErrorMessage(e));
		}
		finally {
			this.database.close();
		}
	}

	async runImport(): Promise<void> {
		const { ctx } = this;

		// Discover available columns on ZCLOUDRECORDING
		const columns = await this.database.all`PRAGMA table_info(ZCLOUDRECORDING)`;
		const columnNames = new Set(columns.map((c: Record<string, any>) => c.name as string));

		const hasFolder = columnNames.has('ZFOLDER');

		// Check for tables
		const allTables = await this.database.all`
			SELECT name FROM sqlite_master WHERE type='table'
		`;
		const tableNames = new Set(allTables.map((t: Record<string, any>) => t.name as string));
		const hasFolderTable = tableNames.has('ZFOLDER');

		// Resolve folders
		const resolvedFolders: Record<number, TFolder> = {};

		if (hasFolderTable && hasFolder) {
			const folders = await this.database.all`SELECT Z_PK, ZENCRYPTEDNAME FROM ZFOLDER WHERE ZENCRYPTEDNAME IS NOT NULL`;
			for (const f of folders) {
				try {
					const folderPath = `${this.rootFolder.path}/${sanitizeFileName(f.ZENCRYPTEDNAME)}`;
					resolvedFolders[f.Z_PK] = await this.createFolders(folderPath);
				}
				catch (e) {
					ctx.reportFailed(f.ZENCRYPTEDNAME, extractErrorMessage(e));
				}
			}
		}

		// Get all recordings
		const recordings = await this.database.all`
			SELECT * FROM ZCLOUDRECORDING WHERE ZPATH IS NOT NULL ORDER BY ZDATE
		`;

		const total = recordings.length;
		let processed = 0;
		const claimedPaths: string[] = [];

		for (const rec of recordings) {
			if (ctx.isCancelled()) break;

			try {
				await this.importRecording(rec, resolvedFolders, claimedPaths);
			}
			catch (e) {
				const name = rec.ZENCRYPTEDTITLE || rec.ZPATH || 'Unknown';
				ctx.reportFailed(name, extractErrorMessage(e));
				console.error(e);
			}

			processed++;
			ctx.reportProgress(processed, total);
		}
	}

	async importRecording(
		rec: Record<string, any>,
		resolvedFolders: Record<number, TFolder>,
		claimedPaths: string[],
	): Promise<void> {
		const { ctx } = this;

		const date = new Date((rec.ZDATE + CORETIME_OFFSET) * 1000);
		const memoTitle = rec.ZENCRYPTEDTITLE || `Recording ${moment(date).format('YYYYMMDD-HHmmss')}`;

		// Format note title using the user's format string
		const noteTitle = this.formatTitle(date, memoTitle);

		// Determine destination folder
		const folder = (rec.ZFOLDER && resolvedFolders[rec.ZFOLDER])
			? resolvedFolders[rec.ZFOLDER]
			: this.rootFolder;

		ctx.status(`Importing ${memoTitle}`);

		// Resolve the audio file path (may be absolute or relative to Recordings dir)
		const audioSourcePath = this.resolveAudioPath(rec.ZPATH);

		// Verify the audio file exists
		if (!await this.fileExists(audioSourcePath)) {
			ctx.reportSkipped(memoTitle, 'audio file not found');
			return;
		}

		// Read the original audio file (need raw bytes for transcript extraction before any conversion)
		const originalAudioData = await fsPromises.readFile(audioSourcePath);

		// Extract transcript from the tsrp atom in the original file
		const transcript = this.extractTranscript(originalAudioData);

		// Convert .qta to .m4a if needed
		let audioData: Buffer;
		let audioFileName: string;

		if (this.convertQta && parseFilePath(audioSourcePath).extension === 'qta') {
			const tmpIn = path.join(os.tmpdir(), 'vm-convert-' + parseFilePath(audioSourcePath).basename + '.qta');
			const tmpOut = path.join(os.tmpdir(), 'vm-convert-' + parseFilePath(audioSourcePath).basename + '.m4a');
			await fsPromises.writeFile(tmpIn, originalAudioData);
			try {
				await new Promise<void>((resolve, reject) => {
					execFile('/usr/bin/afconvert', [tmpIn, tmpOut, '-f', 'm4af', '-d', 'aac'], (err: Error | null) => {
						if (err) reject(err);
						else resolve();
					});
				});
				audioData = await fsPromises.readFile(tmpOut);
				audioFileName = parseFilePath(audioSourcePath).basename + '.m4a';
			}
			finally {
				await fsPromises.unlink(tmpIn).catch(() => {});
				await fsPromises.unlink(tmpOut).catch(() => {});
			}
		}
		else {
			audioData = originalAudioData;
			audioFileName = parseFilePath(audioSourcePath).basename + '.' + parseFilePath(audioSourcePath).extension;
		}

		// Save the note first (to determine the note path for attachment placement)
		const notePath = path.join(folder.path, sanitizeFileName(noteTitle) + '.md');

		// Save audio attachment respecting Obsidian's attachment location settings
		const attachmentPath = await this.getAvailablePathForAttachment(
			audioFileName, claimedPaths, notePath
		);
		claimedPaths.push(attachmentPath);

		// Ensure the attachment folder exists
		const attachmentDir = parseFilePath(attachmentPath).parent;
		if (attachmentDir) {
			await this.createFolders(attachmentDir);
		}

		if (this.vault.getAbstractFileByPath(attachmentPath)) {
			// Attachment already exists (e.g. from a previous import), skip re-creating
		}
		else {
			await this.vault.createBinary(attachmentPath, nodeBufferToArrayBuffer(audioData));
		}
		ctx.reportAttachmentSuccess(audioFileName);

		// Build note content: audio link + transcript
		const attachmentName = parseFilePath(attachmentPath).basename + '.' + parseFilePath(attachmentPath).extension;
		let content = `![[${attachmentName}]]`;

		if (transcript) {
			content += '\n\n' + transcript;
		}

		// Save the markdown note, handling duplicates with incrementing numbers
		// Use case-insensitive comparison because macOS filesystem is case-insensitive
		const sanitizedTitle = sanitizeFileName(noteTitle);
		let finalTitle = sanitizedTitle;
		let i = 1;
		while (
			this.vault.getAbstractFileByPath(normalizePath(path.join(folder.path, finalTitle + '.md'))) ||
			claimedPaths.some(p => p.toLowerCase() === normalizePath(path.join(folder.path, finalTitle + '.md')).toLowerCase())
		) {
			finalTitle = `${sanitizedTitle} ${i}`;
			i++;
		}

		const filePath = normalizePath(path.join(folder.path, finalTitle + '.md'));
		claimedPaths.push(filePath);

		const existing = this.vault.getAbstractFileByPath(filePath);
		if (existing) {
			ctx.reportSkipped(noteTitle);
			return;
		}

		const file = await this.vault.create(filePath, content);

		// Set creation and modification times
		const mtime = date.getTime();
		await this.vault.append(file, '', { ctime: mtime, mtime: mtime });

		ctx.reportNoteSuccess(noteTitle);
	}

	formatTitle(date: Date, memoTitle: string): string {
		if (!this.titleFormat) {
			return memoTitle;
		}

		// Split template on {title}, format only non-empty date segments, then rejoin with the memo title
		const parts = this.titleFormat.split('{title}');
		const formattedParts = parts.map(part => part ? moment(date).format(part) : '');
		return formattedParts.join(memoTitle);
	}

	resolveAudioPath(zpath: string): string {
		if (path.isAbsolute(zpath)) {
			return zpath;
		}
		// Relative paths are resolved against the Recordings directory
		return path.join(this.recordingsPath, zpath);
	}

	/** Extract transcript text from the tsrp atom embedded in an M4A/QTA file. */
	extractTranscript(data: Buffer): string {
		try {
			// Find the transcript JSON by searching for its distinctive payload signature.
			// In .m4a files this lives in a tsrp atom; in .qta files it's inside a meta/ilst structure.
			// Both contain the same JSON with {"attributedString":{"runs":[...]}}
			const marker = Buffer.from('{"attributedString"');
			const idx = data.indexOf(marker);
			if (idx < 0) return '';

			// Parse JSON starting from the marker. Find the end by counting braces.
			let depth = 0;
			let end = idx;
			for (let i = idx; i < data.length; i++) {
				if (data[i] === 0x7B) depth++;       // {
				else if (data[i] === 0x7D) depth--;   // }
				if (depth === 0) { end = i + 1; break; }
			}

			const json = JSON.parse(data.slice(idx, end).toString('utf-8'));
			const runs = json?.attributedString?.runs;
			if (!Array.isArray(runs)) return '';

			return runs.filter((x: unknown) => typeof x === 'string').join('').trim();
		}
		catch {
			return '';
		}
	}

	async fileExists(filePath: string): Promise<boolean> {
		try {
			await fsPromises.access(filePath);
			return true;
		}
		catch {
			return false;
		}
	}
}
