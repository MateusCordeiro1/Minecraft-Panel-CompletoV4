const express = require('express');
const http = require('http');
const socketIo = require('socket.io');
const next = require('next');
const path = require('path');
const fs = require('fs');
const fsp = require('fs').promises;
const axios = require('axios');
const { rimraf } = require('rimraf');
const { spawn } = require('child_process');

const dev = process.env.NODE_ENV !== 'production';
const nextApp = next({ dev, dir: __dirname });
const handle = nextApp.getRequestHandler();

const PORT = process.env.PORT || 3000;
const BASE_DIR = __dirname;
const runningServers = {};

const getJavaPackage = (minecraftVersion) => {
    if (!minecraftVersion) return 'pkgs.jdk17';
    const parts = minecraftVersion.split('.').map(Number);
    if (parts.length < 2) return 'pkgs.jdk17';
    const major = parts[1];
    if (major > 20 || (major === 20 && (parts[2] || 0) >= 5)) return 'pkgs.jdk21';
    if (major >= 17) return 'pkgs.jdk17';
    return 'pkgs.jdk8';
};

const getExistingServers = () => {
    const ignored = new Set(['.next', 'node_modules', 'public', 'src', '.git', 'app', 'logs', 'temp_uploads']);
    try {
        return fs.readdirSync(BASE_DIR, { withFileTypes: true })
            .filter(e => e.isDirectory() && !e.name.startsWith('.') && !ignored.has(e.name))
            .map(e => e.name);
    } catch { return []; }
};

const compareVersions = (a, b) => {
    const cleanA = a.replace(/^(?:Forge:\s*)?MC\s*/, '').replace(/\s*-\s*Build\s*/, '-');
    const cleanB = b.replace(/^(?:Forge:\s*)?MC\s*/, '').replace(/\s*-\s*Build\s*/, '-');
    const partsA = cleanA.split(/[.-]/).map(part => parseInt(part, 10) || 0);
    const partsB = cleanB.split(/[.-]/).map(part => parseInt(part, 10) || 0);
    const len = Math.max(partsA.length, partsB.length);
    for (let i = 0; i < len; i++) {
        const partA = partsA[i] || 0;
        const partB = partsB[i] || 0;
        if (partA !== partB) {
            return partB - partA;
        }
    }
    return 0;
};

async function main() {
    await nextApp.prepare();
    const app = express();
    const server = http.createServer(app);
    const io = socketIo(server, { cors: { origin: '*' } });

    app.delete('/api/servers/:serverName', async (req, res) => {
        const { serverName } = req.params;
        if (runningServers[serverName]) return res.status(400).json({ message: 'Pare o servidor antes de deletar.' });
        const serverDir = path.join(BASE_DIR, serverName);
        if (!getExistingServers().includes(serverName)) return res.status(404).json({ message: 'Servidor não encontrado.' });
        try {
            await rimraf(serverDir);
            io.emit('existing-servers', { servers: getExistingServers(), running: Object.keys(runningServers) });
            res.status(200).json({ message: `Servidor '${serverName}' deletado.` });
        } catch (error) { res.status(500).json({ message: error.message }); }
    });

io.on('connection', (socket) => {
    const emit = (ev, data) => socket.emit(ev, data);
    const logToPanel = (serverName, message) => emit('console-output', { serverName, output: `[PAINEL] ${message}\n` });

    socket.on('get-initial-data', () => emit('existing-servers', { servers: getExistingServers(), running: Object.keys(runningServers) }));

    socket.on('get-versions-for-type', async (type) => {
        try {
            let versions = [];
            if (type === 'vanilla') {
                const r = await axios.get('https://launchermeta.mojang.com/mc/game/version_manifest.json');
                versions = r.data.versions.filter(v => v.type === 'release').map(v => `MC ${v.id}`).sort(compareVersions);
            } else if (type === 'paper') {
                const r = await axios.get('https://api.papermc.io/v2/projects/paper');
                versions = r.data.versions.reverse().map(v => `MC ${v}`);
            } else if (type === 'purpur') {
                const r = await axios.get('https://api.purpurmc.org/v2/purpur');
                versions = r.data.versions.reverse().map(v => `MC ${v}`);
            } else if (type === 'fabric') {
                const r = await axios.get('https://meta.fabricmc.net/v2/versions/game');
                versions = r.data.filter(v => v.stable === true).map(v => `MC ${v.version}`).sort(compareVersions);
            } else if (type === 'forge') {
                try {
                    const data = fs.readFileSync(path.join(BASE_DIR, 'versoes_forge_disponiveis.txt'), 'utf8');
                    versions = data.split('\n').map(v => v.trim()).filter(Boolean).map(v => {
                        const parts = v.split('-');
                        const mcVersion = parts[0];
                        const build = parts.slice(1).join('-');
                        return `Forge: MC ${mcVersion}` + (build ? ` - Build ${build}` : '');
                    }).sort(compareVersions);
                } catch (err) {
                    console.error('Error reading versoes_forge_disponiveis.txt for forge:', err.message);
                    versions = [];
                }
            } else if (type === 'neoforge') {
                try {
                    const r = await axios.get('https://maven.neoforged.net/net/neoforged/neoforge/maven-metadata.xml');
                    const versionRegex = /<version>(.*?)<\/version>/g;
                    versions = [...r.data.matchAll(versionRegex)]
                        .map(m => {
                            const fullVersion = m[1];
                            const parts = fullVersion.split(/[.-]/);
                            if (/^\d+\.\d+/.test(fullVersion) && parts.length >= 2) {
                                const mcVersion = `1.${parts[0]}.${parts[1]}`;
                                return `MC ${mcVersion} - Build ${fullVersion}`;
                            }
                            return `MC ${fullVersion}`;
                        })
                        .sort(compareVersions);
                } catch (err) {
                    console.error('Error fetching neoforge versions:', err.message);
                    versions = [];
                }
            } else if (type === 'spigot') {
                const r = await axios.get('https://hub.spigotmc.org/versions/');
                const versionRegex = /href="((?:\d+\.)+\d+)\.json"/g;
                versions = [...r.data.matchAll(versionRegex)].map(m => `MC ${m[1]}`).sort(compareVersions);
            }
            emit('version-list', { type, versions });
        } catch (e) {
            console.error(`Falha ao buscar versões para ${type}:`, e.message);
            emit('version-list', { type, versions: [], error: 'Falha ao buscar versões' });
        }
    });

    socket.on('start-server', ({ serverName }) => {
        if (runningServers[serverName]) return logToPanel(serverName, 'Servidor já está em execução.');
        const serverDir = path.join(BASE_DIR, serverName);
        const startScript = path.join(serverDir, 'start.sh');
        if (!fs.existsSync(startScript)) return logToPanel(serverName, 'ERRO: Script start.sh não encontrado!');

        logToPanel(serverName, `Iniciando servidor '${serverName}'...`);
        const child = spawn('sh', [startScript], { cwd: serverDir, stdio: ['pipe', 'pipe', 'pipe'] });
        runningServers[serverName] = { process: child, name: serverName };
        emit('server-starting', { serverName });

        child.stdout.on('data', data => emit('console-output', { serverName, output: data.toString() }));
        child.stderr.on('data', data => emit('console-output', { serverName, output: `[ERRO] ${data.toString()}` }));
        child.on('close', code => {
            logToPanel(serverName, `Servidor parado com código ${code}.`);
            delete runningServers[serverName];
            emit('server-stopped', { serverName });
        });
    });

    socket.on('stop-server', ({ serverName }) => {
        const serverProc = runningServers[serverName];
        if (!serverProc) return logToPanel(serverName, 'Servidor não está em execução.');
        logToPanel(serverName, 'Enviando comando stop...');
        serverProc.process.stdin.write('stop\n');
        setTimeout(() => {
            if (runningServers[serverName]) {
                logToPanel(serverName, 'Forçando parada (kill)...');
                serverProc.process.kill('SIGKILL');
            }
        }, 10000);
    });

    socket.on('send-command', ({ serverName, command }) => {
        const serverProc = runningServers[serverName];
        if (serverProc && command) serverProc.process.stdin.write(command + '\n');
        else logToPanel(serverName, 'Comando não enviado: servidor parado ou comando vazio.');
    });

    socket.on('create-server', async ({ serverName, versionName, serverType }) => {
        const originalVersionName = versionName;

        let processedVersionName = originalVersionName;
        if (serverType === 'forge') {
            processedVersionName = originalVersionName.replace(/^Forge: MC /, '').replace(/ - Build /, '-');
        } else if (serverType === 'neoforge') {
            const match = originalVersionName.match(/ - Build (.*)$/);
            if (match) {
                processedVersionName = match[1];
            } else {
                processedVersionName = originalVersionName.replace(/^MC /, '');
            }
        } else {
            processedVersionName = originalVersionName.replace(/^MC /, '');
        }
        versionName = processedVersionName;

        const log = (msg) => emit('creation-status', msg);
        const serverDir = path.join(BASE_DIR, serverName);
        try {
            log(`Iniciando criação de '${serverName}' (${serverType} ${originalVersionName})...\n`);
            if (!serverName || !/^[a-zA-Z0-9_.-]+$/.test(serverName)) throw new Error('Nome de servidor inválido.');
            if (getExistingServers().includes(serverName)) throw new Error(`Servidor '${serverName}' já existe.`);

            await fsp.mkdir(serverDir); log('Diretório criado.\n');
            const javaPackage = getJavaPackage(versionName);
            await fsp.writeFile(path.join(serverDir, 'shell.nix'), `{ pkgs ? import <nixpkgs> {} }: pkgs.mkShell { buildInputs = [ ${javaPackage} pkgs.wget ]; }`);
            log(`Java ${javaPackage} configurado.\n`);

            if (fs.existsSync(path.join(BASE_DIR, 'playit-linux-amd64'))) {
              await fsp.copyFile(path.join(BASE_DIR, 'playit-linux-amd64'), path.join(serverDir, 'playit-linux-amd64'));
              await fsp.chmod(path.join(serverDir, 'playit-linux-amd64'), '755');
              log('Playit.gg copiado.\n');
            }

            const startSh = `#!/bin/sh\necho "--- Iniciando Playit.gg em segundo plano... (logs em playit.log)"\n./playit-linux-amd64 > playit.log 2>&1 &\nPLAYIT_PID=$!\ntrap 'echo "--- Parando Playit.gg..."; kill $PLAYIT_PID' EXIT\n\nsleep 5\n\necho "--- Iniciando servidor Minecraft..."\nnix-shell shell.nix --run "if [ -f run.sh ]; then sh run.sh; else java -Xms1G -Xmx4G -jar server.jar nogui; fi"\n`;
            await fsp.writeFile(path.join(serverDir, 'start.sh'), startSh); await fsp.chmod(path.join(serverDir, 'start.sh'), '755');
            log('Script start.sh criado.\n');
            await fsp.writeFile(path.join(serverDir, 'eula.txt'), 'eula=true'); log('EULA aceito.\n');

            if (serverType === 'forge' || serverType === 'neoforge') {
                const installerBaseUrl = serverType === 'neoforge'
                    ? `https://maven.neoforged.net/net/neoforged/neoforge`
                    : `https://maven.minecraftforge.net/net/minecraftforge/forge`;

                const installerJarName = serverType === 'neoforge'
                    ? `neoforge-${versionName}-installer.jar`
                    : `forge-${versionName}-installer.jar`;

                const installerUrl = `${installerBaseUrl}/${versionName}/${installerJarName}`;

                log(`Identificado servidor ${serverType}. Baixando instalador...\n`);
                log(`Baixando instalador de ${installerUrl}\n`);
                const installerPath = path.join(serverDir, 'installer.jar');

                const response = await axios({ method: 'GET', url: installerUrl, responseType: 'stream' });
                const writer = fs.createWriteStream(installerPath);
                response.data.pipe(writer);
                await new Promise((resolve, reject) => { writer.on('finish', resolve); writer.on('error', reject); });

                log('Download do instalador concluído.\n');

                log(`Executando o instalador do ${serverType}... Isso pode levar alguns minutos.\n`);
                await new Promise((resolve, reject) => {
                    const installerProc = spawn('nix-shell', ['shell.nix', '--run', `java -jar installer.jar --installServer`], { cwd: serverDir });
                    installerProc.stdout.on('data', (data) => log(`[INSTALADOR] ${data.toString()}`));
                    installerProc.stderr.on('data', (data) => log(`[INSTALADOR ERRO] ${data.toString()}`));
                    installerProc.on('close', (code) => {
                        if (code === 0) {
                            log(`Instalador do ${serverType} finalizado com sucesso.\n`);
                            resolve();
                        } else {
                            reject(new Error(`O instalador do ${serverType} falhou com o código ${code}.`));
                        }
                    });
                });
            } else if (serverType === 'spigot') {
                log('Identificado servidor Spigot. Baixando BuildTools...\n');
                const buildToolsUrl = 'https://hub.spigotmc.org/jenkins/job/BuildTools/lastSuccessfulBuild/artifact/target/BuildTools.jar';
                const buildToolsPath = path.join(serverDir, 'BuildTools.jar');
                log(`Baixando BuildTools de ${buildToolsUrl}\n`);
                const response = await axios({ method: 'GET', url: buildToolsUrl, responseType: 'stream' });
                const writer = fs.createWriteStream(buildToolsPath);
                await new Promise((resolve, reject) => { writer.on('finish', resolve); writer.on('error', reject); });
                log('Download do BuildTools.jar concluído.\n');
                log(`Executando o BuildTools para a versão ${versionName}... Isso pode levar vários minutos.\n`);
                await new Promise((resolve, reject) => {
                    const buildToolsProc = spawn('nix-shell', ['shell.nix', '--run', `java -jar BuildTools.jar --rev ${versionName}`], { cwd: serverDir });
                    buildToolsProc.stdout.on('data', (data) => log(`[BuildTools] ${data.toString()}`));
                    buildToolsProc.stderr.on('data', (data) => log(`[BuildTools ERRO] ${data.toString()}`));
                    buildToolsProc.on('close', (code) => {
                        if (code !== 0) return reject(new Error(`BuildTools falhou com o código ${code}.`));
                        log('BuildTools finalizado com sucesso.\n');
                        const spigotJarName = `spigot-${versionName}.jar`;
                        const spigotJarPath = path.join(serverDir, spigotJarName);
                        if (fs.existsSync(spigotJarPath)) {
                            fs.renameSync(spigotJarPath, path.join(serverDir, 'server.jar'));
                            log(`Renomeado ${spigotJarName} para server.jar.\n`);
                            resolve();
                        } else {
                            reject(new Error(`Arquivo ${spigotJarName} não encontrado após a execução do BuildTools.`));
                        }
                    });
                });
            } else {
                let downloadUrl;
                if (serverType === 'vanilla') {
                    const r = await axios.get('https://launchermeta.mojang.com/mc/game/version_manifest.json');
                    const v_url = r.data.versions.find(v => v.id === versionName)?.url;
                    if (!v_url) throw new Error(`URL da versão ${versionName} não encontrada.`);
                    const v_info = await axios.get(v_url);
                    downloadUrl = v_info.data.downloads.server.url;
                } else if (serverType === 'paper') {
                    const api = 'https://api.papermc.io/v2/projects/paper';
                    const builds = await axios.get(`${api}/versions/${versionName}/builds`);
                    const latest = builds.data.builds.pop().build;
                    downloadUrl = `${api}/versions/${versionName}/builds/${latest}/downloads/paper-${versionName}-${latest}.jar`;
                } else if (serverType === 'purpur') {
                    const api = 'https://api.purpurmc.org/v2/purpur';
                    const builds = await axios.get(`${api}/${versionName}`);
                    const latest = builds.data.builds.latest;
                    downloadUrl = `${api}/${versionName}/${latest}/download`;
                } else {
                    throw new Error(`A criação de servidores do tipo '${serverType}' não é suportada automaticamente.`);
                }

                log(`Baixando ${serverType} JAR de ${downloadUrl}\n`);
                const response = await axios({ method: 'GET', url: downloadUrl, responseType: 'stream' });
                const writer = fs.createWriteStream(path.join(serverDir, 'server.jar'));
                response.data.pipe(writer);
                await new Promise((resolve, reject) => { writer.on('finish', resolve); writer.on('error', reject); });
                log('Download do server.jar concluído!\n');
            }
            
            log(`*** Servidor '${serverName}' criado com sucesso! ***\n`);
            emit('existing-servers', { servers: getExistingServers(), running: Object.keys(runningServers) });
        } catch (error) {
            log(`ERRO FATAL: ${error.message}\n`);
            log('Deletando diretório do servidor para limpeza...\n');
            if (fs.existsSync(serverDir)) await rimraf(serverDir);
            emit('existing-servers', { servers: getExistingServers(), running: Object.keys(runningServers) });
        }
    });
});

app.all('*', (req, res) => handle(req, res));
server.listen(PORT, (err) => { if (err) throw err; console.log(`> Painel pronto em http://localhost:${PORT}`); });
}

main().catch(err => { console.error('Erro fatal ao inicializar:', err); process.exit(1); });
