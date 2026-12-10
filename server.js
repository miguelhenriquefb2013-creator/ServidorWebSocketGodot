
const express = require("express");
const WebSocket = require("ws");
const {
    v4: uuidv4
} = require("uuid");

const app = express();
const PORT = process.env.PORT || 9090;

const server = app.listen(PORT, () => {
    console.log(`Servidor iniciado na porta: ${PORT}`);
});

const wss = new WebSocket.Server({
    server
});

const rooms = new Map();

// ========================
// SOBREVIVENTES DISPONÍVEIS
// ========================

const AVAILABLE_SURVIVORS = new Set([
    "charlie",
    "tasha"
]);

// ========================
// UTILITÁRIOS
// ========================

function generateRoomCode(length = 5) {
    const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    let result = "";

    for (let i = 0; i < length; i++) {
        result += chars.charAt(Math.floor(Math.random() * chars.length));
    }

    return result;
}

function sendToSocket(socket, command, content = {}) {
    if (socket && socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({
            cmd: command,
            content
        }));
    }
}

function sendToRoom(room, command, content = {}) {
    for (const client of Object.values(room.players)) {
        sendToSocket(client, command, content);
    }
}

function getRoomPlayerCount(room) {
    return Object.keys(room.players).length;
}

function getReadyCount(room) {
    return room.readyPlayers.size;
}

function sendReadyUpdate(room) {
    sendToRoom(room, "ready_update", {
        ready: getReadyCount(room),
        total: getRoomPlayerCount(room)
    });
}

// ========================
// FINALIZAR EXTRAÇÃO
// ========================

function finishExtraction(room, roomCode) {
    if (!room || !room.extractionActive) return;

    room.extractionActive = false;
    room.missionFinished = true;

    if (room.extractionTimer) {
        clearTimeout(room.extractionTimer);
        room.extractionTimer = null;
    }

    const savedPlayers = [];
    const eliminatedPlayers = [];

    for (const playerUuid of room.extractionPlayers) {
        if (room.escapedPlayers.has(playerUuid)) {
            savedPlayers.push(playerUuid);
        } else {
            eliminatedPlayers.push(playerUuid);
        }
    }

    const missionRewards = {
        mission_01: 100,
        mission_02: 200,
        mission_03: 250
    };

    const reward = missionRewards[room.missionId] || 0;

    console.log(
        `Extração encerrada na sala ${roomCode}. ` +
        `Salvos: ${savedPlayers.length}. ` +
        `Eliminados: ${eliminatedPlayers.length}. ` +
        `Recompensa: ${reward}.`
    );

    sendToRoom(room, "extraction_finished", {
        mission_id: room.missionId,
        saved_players: savedPlayers,
        eliminated_players: eliminatedPlayers,
        reward
    });

    // A cota pertence à missão que acabou; não é a recompensa.
    room.coins = 0;
    sendToRoom(room, "coins_update", {
        coins: room.coins
    });

    // Dá tempo para todos carregarem o lobby antes de liberar outra missão.
    room.lobbyResetTimer = setTimeout(() => {
        resetMissionForLobby(room, roomCode);
    }, 6000);
}

function resetMissionForLobby(room, roomCode) {
    if (!room || rooms.get(roomCode) !== room) return;

    room.missionId = null;
    room.missionStarted = false;
    room.missionReady = false;
    room.missionFinished = false;
    room.lobbyStarted = true;

    room.readyPlayers.clear();
    room.completedMissionObjectives.clear();
    room.completedPuzzles.clear();
    room.puzzleLocks.clear();
    room.hidingSpots.clear();

    room.extractionActive = false;
    room.extractionEndAt = 0;
    room.extractionPlayers.clear();
    room.escapedPlayers.clear();
    room.changeeLoneliness = 100;
    room.killerState = null;

    if (room.extractionTimer) {
        clearTimeout(room.extractionTimer);
        room.extractionTimer = null;
    }

    if (room.lobbyResetTimer) {
        clearTimeout(room.lobbyResetTimer);
        room.lobbyResetTimer = null;
    }

    console.log(`Sala ${roomCode} pronta para selecionar outra missão.`);
}

// ========================
// SISTEMA DE JOGADORES
// ========================

const playerlist = {
    players: [],

    get(uuid) {
        return this.players.find(player => player.uuid === uuid);
    },

    add(uuid, roomCode) {
        const playersInRoom = this.getByRoom(roomCode);
        const isFirstPlayer = playersInRoom.length === 0;

        const player = {
            uuid,
            room: roomCode,
            survivor_id: "charlie",
            x: isFirstPlayer ? 550 : 700,
            y: 300,
            is_hiding: false,
            hiding_spot_id: ""
        };

        this.players.push(player);

        return player;
    },

    setSurvivor(uuid, survivorId) {
        const player = this.get(uuid);

        if (!player) return false;

        player.survivor_id = survivorId;

        return true;
    },

    update(uuid, newX, newY, newZ, newRY) {
        const player = this.get(uuid);

        if (!player) return;

        player.x = newX;
        player.y = newY;
        player.z = newZ;
        player.r_y = newRY;
    },

    remove(uuid) {
        this.players = this.players.filter(
            player => player.uuid !== uuid
        );
    },

    getByRoom(roomCode) {
        return this.players.filter(
            player => player.room === roomCode
        );
    }
};

// ========================
// VERIFICAR OBJETIVOS DA MISSÃO
// ========================

function checkMissionObjectives(room, roomCode) {
    if (!room || !room.missionStarted || room.missionReady) return;

    const requirements = {
        mission_01: { coins: 100, objectives: 0 },
        mission_02: { coins: 450, objectives: 3 },
        mission_03: { coins: 450, objectives: 4 }
    };

    const requirement = requirements[room.missionId];
    if (!requirement) return;

    if (room.coins < requirement.coins) return;
    if (room.completedMissionObjectives.size < requirement.objectives) return;

    room.missionReady = true;

    console.log(`Objetivos concluídos na sala ${roomCode}. Iniciando Overclock.`);

    sendToRoom(room, "mission_objectives_ready", {
        mission_id: room.missionId,
        coins: room.coins,
        completed_objectives: room.completedMissionObjectives.size,
        required_objectives: requirement.objectives
    });
}

// ========================
// INICIAR MISSÃO
// ========================

function tryStartMission(room, roomCode) {
    if (!room) return;

    if (room.missionStarted) return;

    if (room.missionId === null) return;

    const total = getRoomPlayerCount(room);
    const ready = getReadyCount(room);

    if (total === 0) return;

    if (ready !== total) return;

    room.missionStarted = true;

    console.log(
        `Iniciando missão ${room.missionId} na sala ${roomCode}`
    );

    sendToRoom(room, "mission_started", {
        mission_id: room.missionId
    });
}

// ========================
// WEBSOCKET
// ========================

wss.on("connection", (socket) => {

    const uuid = uuidv4();
    socket.uuid = uuid;

    console.log(`Cliente conectado: ${uuid}`);

    sendToSocket(socket, "joined_server", {
        uuid
    });

    socket.on("message", (message) => {

        let data;

        try {
            data = JSON.parse(message.toString());
        } catch (err) {
            console.error("Erro ao interpretar mensagem:", err);
            return;
        }

        if (!data || typeof data.cmd !== "string") {
            return;
        }

        const content = data.content || {};

        switch (data.cmd) {

            case "coins_change": {

                const room = rooms.get(socket.roomId);

                if (!room || !room.players[uuid]) return;

                const amount = content.amount;

                if (!Number.isSafeInteger(amount)) return;

                const newCoins = room.coins + amount;

                if (newCoins < 0) return;

                room.coins = newCoins;

                sendToRoom(room, "coins_update", {
                    coins: room.coins
                });

                checkMissionObjectives(room, socket.roomId);

                break;
            }

            // ========================
            // CRIAR SALA
            // ========================

            case "create_room": {

                if (socket.roomId) {
                    sendToSocket(socket, "error", {
                        msg: "Você já está em uma sala."
                    });
                    return;
                }

                let newRoomId;

                do {
                    newRoomId = generateRoomCode();
                } while (rooms.has(newRoomId));

                socket.roomId = newRoomId;

                const room = {
                    players: {},
                    hostUuid: uuid,
                    killerState: null,
                    missionId: null,
                    readyPlayers: new Set(),
                    missionStarted: false,
                    lobbyStarted: false,
                    coins: 0,
                    hidingSpots: new Map(),
                    puzzleLocks: new Map(),
                    completedPuzzles: new Set(),
                    completedMissionObjectives: new Set(),
                    missionReady: false,
                    extractionActive: false,
                    missionFinished: false,
                    extractionEndAt: 0,
                    extractionTimer: null,
                    lobbyResetTimer: null,
                    extractionPlayers: new Set(),
                    escapedPlayers: new Set(),
                    changeeLoneliness: 100
                };

                rooms.set(newRoomId, room);

                room.players[uuid] = socket;

                const newPlayer = playerlist.add(
                    uuid,
                    newRoomId
                );

                console.log(`Sala ${newRoomId} criada por ${uuid}`);

                sendToSocket(socket, "room_created", {
                    code: newRoomId,
                    host_uuid: room.hostUuid
                });

                sendToSocket(socket, "coins_update", {
                    coins: room.coins
                });

                sendToSocket(socket, "spawn_local_player", {
                    player: newPlayer
                });

                break;
            }

            // ========================
            // ENTRAR NA SALA
            // ========================

            case "join_room": {

                if (socket.roomId) {
                    sendToSocket(socket, "error", {
                        msg: "Você já está em uma sala."
                    });
                    return;
                }

                const roomCode = String(
                    content.code || ""
                ).toUpperCase();

                const roomToJoin = rooms.get(roomCode);

                if (!roomToJoin) {
                    sendToSocket(socket, "error", {
                        msg: "Sala não encontrada."
                    });
                    return;
                }

                if (roomToJoin.missionStarted) {
                    sendToSocket(socket, "error", {
                        msg: "A missão já começou."
                    });
                    return;
                }

                socket.roomId = roomCode;

                roomToJoin.players[uuid] = socket;

                const newPlayer = playerlist.add(
                    uuid,
                    roomCode
                );

                console.log(
                    `Jogador ${uuid} entrou na sala ${roomCode}`
                );

                sendToSocket(socket, "room_joined", {
                    code: roomCode,
                    host_uuid: roomToJoin.hostUuid
                });

                sendToSocket(socket, "coins_update", {
                    coins: roomToJoin.coins
                });

                sendToSocket(socket, "spawn_local_player", {
                    player: newPlayer
                });

                const roomPlayers = playerlist
                    .getByRoom(roomCode)
                    .filter(player => player.uuid !== uuid);

                sendToSocket(socket, "spawn_network_players", {
                    players: roomPlayers
                });

                // ENVIAR POSIÇÃO DO KILLER

                if (roomToJoin.killerState !== null) {
                    sendToSocket(socket, "killer_update", {
                        ...roomToJoin.killerState
                    });
                }

                // AVISAR OS OUTROS JOGADORES

                for (const clientUuid in roomToJoin.players) {

                    const client = roomToJoin.players[clientUuid];

                    if (client !== socket) {
                        sendToSocket(client, "spawn_new_player", {
                            player: newPlayer
                        });
                    }
                }

                // JOGADOR NOVO TAMBÉM VAI PARA O LOBBY

                if (roomToJoin.lobbyStarted) {
                    sendToSocket(socket, "start_game", {});
                }

                // SINCRONIZAR MISSÃO EM PREPARAÇÃO

                if (roomToJoin.missionId !== null) {

                    sendToSocket(socket, "mission_selected", {
                        mission_id: roomToJoin.missionId
                    });

                    sendReadyUpdate(roomToJoin);
                }

                break;
            }

            // ========================
            // SELECIONAR SOBREVIVENTE
            // ========================

            case "select_survivor": {

                const room = rooms.get(socket.roomId);

                if (!room || !room.players[uuid]) return;

                if (room.missionStarted) return;

                const survivorId = String(
                    content.survivor_id || ""
                ).trim().toLowerCase();

                if (!AVAILABLE_SURVIVORS.has(survivorId)) {
                    sendToSocket(socket, "error", {
                        msg: "Sobrevivente inválido."
                    });
                    return;
                }

                playerlist.setSurvivor(uuid, survivorId);

                console.log(
                    `${uuid} selecionou o sobrevivente ${survivorId}`
                );

                sendToRoom(room, "survivor_selected", {
                    uuid,
                    survivor_id: survivorId
                });

                break;
            }

            // ========================
            // INICIAR JOGO
            // ========================

            case "start_game": {

                const room = rooms.get(socket.roomId);

                if (!room || !room.players[uuid]) return;

                if (content.start_game !== true) return;

                if (room.lobbyStarted) return;

                room.lobbyStarted = true;

                console.log(
                    `Sala ${socket.roomId} iniciou o jogo!`
                );

                sendToRoom(room, "start_game", {});

                break;
            }

            // ========================
            // SELECIONAR MISSÃO
            // ========================

            case "select_mission": {

                const room = rooms.get(socket.roomId);

                if (!room || !room.players[uuid]) return;

                if (
                    !room.lobbyStarted ||
                    room.missionStarted ||
                    room.missionFinished
                ) {
                    return;
                }

                const missionId = content.mission_id;

                if (
                    typeof missionId !== "string" ||
                    missionId.trim().length === 0
                ) {
                    return;
                }

                // PRIMEIRA SELEÇÃO

                if (room.missionId === null) {

                    room.missionId = missionId;
                    room.readyPlayers.clear();
                    room.completedMissionObjectives.clear();
                    room.missionReady = false;

                    console.log(
                        `Sala ${socket.roomId} selecionou ${missionId}`
                    );

                } else if (room.missionId !== missionId) {

                    sendToSocket(socket, "error", {
                        msg: "Outro jogador já selecionou uma missão diferente."
                    });

                    return;
                }

                // AVISAR TODOS

                sendToRoom(room, "mission_selected", {
                    mission_id: room.missionId
                });

                sendReadyUpdate(room);

                break;
            }

            // ========================
            // JOGADOR FICA PRONTO
            // ========================

            case "player_ready": {

                const room = rooms.get(socket.roomId);

                if (!room || !room.players[uuid]) return;

                if (
                    room.missionStarted ||
                    room.missionId === null
                ) {
                    return;
                }

                room.readyPlayers.add(uuid);

                console.log(
                    `${uuid} está pronto (${getReadyCount(room)}/${getRoomPlayerCount(room)})`
                );

                sendReadyUpdate(room);

                tryStartMission(room, socket.roomId);

                break;
            }

            // ========================
            // ESCONDERIJO
            // ========================

            case "hide_request": {

                const room = rooms.get(socket.roomId);

                if (!room || !room.players[uuid]) return;

                const action = content.action;
                const spotId = String(content.spot_id || "");

                if (!spotId) return;

                const player = playerlist.get(uuid);

                if (!player) return;

                // ENTRAR NO ESCONDERIJO

                if (action === "enter") {

                    if (player.is_hiding) return;

                    const occupyingUuid = room.hidingSpots.get(spotId);

                    if (occupyingUuid && occupyingUuid !== uuid) {
                        sendToSocket(socket, "hide_result", {
                            accepted: false,
                            action: "enter",
                            spot_id: spotId
                        });
                        return;
                    }

                    room.hidingSpots.set(spotId, uuid);

                    player.is_hiding = true;
                    player.hiding_spot_id = spotId;
                }

                // SAIR DO ESCONDERIJO

                else if (action === "exit") {

                    if (!player.is_hiding) return;

                    if (player.hiding_spot_id !== spotId) return;

                    if (room.hidingSpots.get(spotId) !== uuid) return;

                    room.hidingSpots.delete(spotId);

                    player.is_hiding = false;
                    player.hiding_spot_id = "";
                } else {
                    return;
                }

                sendToRoom(room, "hiding_state", {
                    uuid,
                    is_hiding: player.is_hiding,
                    spot_id: spotId
                });

                sendToSocket(socket, "hide_result", {
                    accepted: true,
                    action,
                    spot_id: spotId
                });

                break;
            }

            // ========================
            // POSIÇÃO
            // ========================

            case "position": {

                const room = rooms.get(socket.roomId);

                if (!room || !room.players[uuid]) return;

                playerlist.update(
                    uuid,
                    content.x,
                    content.y,
                    content.z,
                    content.r_y
                );

                for (const clientUuid in room.players) {

                    const client = room.players[clientUuid];

                    if (client !== socket) {

                        sendToSocket(client, "update_position", {
                            uuid,
                            x: content.x,
                            y: content.y,
                            z: content.z,
                            r_y: content.r_y,
                            animation: content.animation
                        });
                    }
                }

                break;
            }

            // ========================
            // SINCRONIZAÇÃO DO KILLER
            // ========================

            case "killer_position": {

                const room = rooms.get(socket.roomId);

                if (!room || !room.players[uuid]) return;

                // Somente o host pode controlar o Killer.
                if (room.hostUuid !== uuid) return;

                const {
                    x,
                    y,
                    z,
                    r_y
                } = content;

                if (![x, y, z, r_y].every(Number.isFinite)) {
                    return;
                }

                room.killerState = {
                    x,
                    y,
                    z,
                    r_y
                };

                sendToRoom(room, "killer_update", room.killerState);

                break;
            }

            // ========================
            // SINCRONIZAR LONELINESS DO CHANGEE
            // ========================

            case "changee_loneliness": {

                const room = rooms.get(socket.roomId);

                if (!room || !room.players[uuid]) return;

                // Somente o host calcula e envia a barra do Changee.
                if (room.hostUuid !== uuid) return;

                const value = Number(content.value);

                if (!Number.isFinite(value)) return;

                room.changeeLoneliness = Math.max(0, Math.min(100, value));

                sendToRoom(room, "changee_loneliness_update", {
                    value: room.changeeLoneliness
                });

                break;
            }

            // ========================
            // CONCLUIR OBJETIVO DA MISSÃO
            // ========================

            case "mission_objective_complete": {

                const room = rooms.get(socket.roomId);

                if (!room || !room.players[uuid]) return;
                if (!room.missionStarted || room.missionReady) return;

                const objectiveId = String(content.objective_id || "").trim();
                if (!objectiveId || objectiveId.length > 80) return;

                // IDs permitidos conforme a missão selecionada.
                const validIds = {
                    mission_02: new Set(["music_box_1", "music_box_2", "music_box_3"]),
                    mission_03: new Set(["valve_1", "valve_2", "valve_3", "valve_4"])
                };

                const missionIds = validIds[room.missionId];
                if (!missionIds || !missionIds.has(objectiveId)) return;

                if (room.completedMissionObjectives.has(objectiveId)) return;

                room.completedMissionObjectives.add(objectiveId);

                sendToRoom(room, "mission_objective_update", {
                    objective_id: objectiveId,
                    completed: true,
                    completed_count: room.completedMissionObjectives.size
                });

                checkMissionObjectives(room, socket.roomId);

                break;
            }

            // ========================
            // BLOQUEAR PUZZLE
            // ========================

            case "puzzle_lock_request": {

                const room = rooms.get(socket.roomId);

                if (!room || !room.players[uuid]) return;

                const puzzleId = String(
                    content.objective_id || ""
                ).trim();

                if (!puzzleId) return;

                if (room.completedPuzzles.has(puzzleId)) {
                    sendToSocket(socket, "puzzle_lock_update", {
                        objective_id: puzzleId,
                        locked: false,
                        completed: true,
                        owner_uuid: ""
                    });
                    return;
                }

                const owner = room.puzzleLocks.get(puzzleId);

                if (owner && owner !== uuid) {
                    sendToSocket(socket, "puzzle_lock_update", {
                        objective_id: puzzleId,
                        locked: true,
                        completed: false,
                        owner_uuid: owner
                    });
                    return;
                }

                room.puzzleLocks.set(puzzleId, uuid);

                sendToRoom(room, "puzzle_lock_update", {
                    objective_id: puzzleId,
                    locked: true,
                    completed: false,
                    owner_uuid: uuid
                });

                break;
            }

            // ========================
            // LIBERAR PUZZLE
            // ========================

            case "puzzle_lock_release": {

                const room = rooms.get(socket.roomId);

                if (!room || !room.players[uuid]) return;

                const puzzleId = String(
                    content.objective_id || ""
                );

                if (room.puzzleLocks.get(puzzleId) !== uuid) return;

                room.puzzleLocks.delete(puzzleId);

                sendToRoom(room, "puzzle_lock_update", {
                    objective_id: puzzleId,
                    locked: false,
                    completed: false,
                    owner_uuid: uuid
                });

                break;
            }

            // ========================
            // CONCLUIR PUZZLE
            // ========================

            case "puzzle_complete": {

                const room = rooms.get(socket.roomId);

                if (!room || !room.players[uuid]) return;

                const puzzleId = String(
                    content.objective_id || ""
                );

                if (room.puzzleLocks.get(puzzleId) !== uuid) return;

                room.puzzleLocks.delete(puzzleId);
                room.completedPuzzles.add(puzzleId);

                sendToRoom(room, "puzzle_lock_update", {
                    objective_id: puzzleId,
                    locked: false,
                    completed: true,
                    owner_uuid: uuid
                });

                break;
            }

            // ========================
            // INICIAR EXTRAÇÃO
            // ========================

            case "extraction_start": {

                const room = rooms.get(socket.roomId);

                if (!room || !room.players[uuid]) return;

                // Somente o host pode iniciar a extração.
                if (room.hostUuid !== uuid) return;

                if (!room.missionStarted || !room.missionReady) return;

                if (room.extractionActive || room.missionFinished) return;

                const duration = Number(content.duration);

                if (!Number.isInteger(duration)) return;

                if (duration < 30 || duration > 300) return;

                room.extractionActive = true;
                room.missionFinished = false;
                room.extractionEndAt = Date.now() + duration * 1000;

                room.extractionPlayers = new Set(
                    Object.keys(room.players)
                );

                room.escapedPlayers = new Set();

                console.log(
                    `Overclock iniciado na sala ${socket.roomId}. ` +
                    `Tempo: ${duration} segundos.`
                );

                sendToRoom(room, "extraction_started", {
                    duration,
                    end_at: room.extractionEndAt,
                    total_players: room.extractionPlayers.size,
                    escaped: 0
                });

                room.extractionTimer = setTimeout(() => {
                    finishExtraction(room, socket.roomId);
                }, duration * 1000);

                break;
            }

            // ========================
            // JOGADOR CHEGOU À SAFEZONE
            // ========================

            case "extraction_escape": {

                const room = rooms.get(socket.roomId);

                if (!room || !room.players[uuid]) return;

                if (!room.extractionActive) return;

                if (!room.extractionPlayers.has(uuid)) return;

                if (room.escapedPlayers.has(uuid)) return;

                room.escapedPlayers.add(uuid);

                sendToRoom(room, "extraction_player_escaped", {
                    uuid,
                    escaped: room.escapedPlayers.size,
                    total: room.extractionPlayers.size
                });

                console.log(
                    `Jogador ${uuid} chegou à SafeZone ` +
                    `(${room.escapedPlayers.size}/${room.extractionPlayers.size}).`
                );

                break;
            }

            // ========================
            // CHAT
            // ========================

            case "chat": {

                const room = rooms.get(socket.roomId);

                if (!room || !room.players[uuid]) return;

                sendToRoom(room, "new_chat_message", {
                    uuid,
                    msg: content.msg
                });

                break;
            }
        }
    });

    // ========================
    // DESCONECTAR
    // ========================

    socket.on("close", () => {

        console.log(`Cliente desconectado: ${uuid}`);

        playerlist.remove(uuid);

        const roomCode = socket.roomId;
        const room = rooms.get(roomCode);

        if (!room) return;

        // LIBERAR ESCONDERIJOS DO JOGADOR

        for (const [spotId, occupyingUuid] of room.hidingSpots) {

            if (occupyingUuid === uuid) {

                room.hidingSpots.delete(spotId);

                sendToRoom(room, "hiding_state", {
                    uuid,
                    is_hiding: false,
                    spot_id: spotId
                });
            }
        }

        // LIBERAR PUZZLES DO JOGADOR DESCONECTADO

        for (const [puzzleId, ownerUuid] of room.puzzleLocks) {

            if (ownerUuid === uuid) {

                room.puzzleLocks.delete(puzzleId);

                sendToRoom(room, "puzzle_lock_update", {
                    objective_id: puzzleId,
                    locked: false,
                    completed: false,
                    owner_uuid: uuid
                });
            }
        }

        delete room.players[uuid];

        // TRANSFERIR HOST

        if (room.hostUuid === uuid) {

            room.hostUuid = Object.keys(room.players)[0] || null;

            if (room.hostUuid) {
                sendToRoom(room, "host_changed", {
                    host_uuid: room.hostUuid
                });

                console.log(
                    `Novo host da sala ${roomCode}: ${room.hostUuid}`
                );
            }
        }

        room.readyPlayers.delete(uuid);

        // AVISAR OS OUTROS JOGADORES

        sendToRoom(room, "player_disconnected", {
            uuid
        });

        // REMOVER SALA VAZIA

        if (getRoomPlayerCount(room) === 0) {

            if (room.extractionTimer) {
                clearTimeout(room.extractionTimer);
                room.extractionTimer = null;
            }

            if (room.lobbyResetTimer) {
                clearTimeout(room.lobbyResetTimer);
                room.lobbyResetTimer = null;
            }

            rooms.delete(roomCode);

            console.log(
                `Sala ${roomCode} vazia e removida.`
            );

            return;
        }

        // ATUALIZAR PREPARAÇÃO

        if (room.missionId !== null && !room.missionStarted) {

            sendReadyUpdate(room);

            tryStartMission(room, roomCode);
        }
    });
});

// ========================
// ERROS DO SERVIDOR
// ========================

wss.on("error", (error) => {
    console.error("Erro no WebSocket:", error);
});

server.on("error", (error) => {
    console.error("Erro no servidor:", error);
});
