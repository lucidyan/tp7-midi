// =====================================================================
// TP-7 MIDI Controller - Web MIDI + BLE MIDI Implementation
// =====================================================================

let midiOutput = null;
let midiAccess = null;
let lastUsbId = null;
let usbChoiceVersion = 0;

// BLE MIDI
const BLE_MIDI_SERVICE = '03b80e5a-ede8-4b33-a751-6ce34ec4c700';
const BLE_MIDI_CHARACTERISTIC = '7772e5db-3868-4112-a1a9-f2669d106bf3';
let bleDevice = null;
let bleOutput = null;
let connectionType = null; // 'usb' or 'ble'
const heldCues = new Map();

// =====================================================================
// Constants
// =====================================================================

const MIDI = {
    MIN: 0,
    MAX: 127,
    CENTER: 64,
    ON: 127,
    OFF: 0,
    PITCH_OFFSET: 8192,  // Added to signed value to get unsigned MIDI pitch bend
    PITCH_MIN: -8192,
    PITCH_MAX: 8191,
};

const TP7 = {
    // CC Numbers
    CC_VOLUME: 7,
    CC_GAIN: 9,
    CC_REC_ARM: 14,
    CC_CUE_REC: 16,
    CC_LOOP: 17,
    CC_TRANSPORT: 18,
    CC_MUTE: 120,

    // Tracks
    STEREO_TRACKS: 6,
    INPUT_CHANNELS: 3,

    // Gain
    MAX_GAIN_DB: 42,

    // Transport/Rocker speeds
    SPEED_STOP: 64,
    SPEED_REW_1X: 60,
    SPEED_FWD_1X: 68,
    SPEED_MAX_REW: 0,
    SPEED_MAX_FWD: 127,

    // Playback stop compensation
    STOP_COMPENSATION_PITCH: 708,

    // Cues
    CUE_MIN: 8,
    CUE_MAX: 128,
    CUE_STEP: 8,
};

// State
const state = {
    transport: TP7.SPEED_STOP,
    loopState: 'off',
    cueRecMode: false,
    cues: new Set(),
    cueCount: TP7.CUE_MIN,
};

// The selected tab only configures a connection. It need not be the active output.
function showConnectionTab(type) {
    const usb = type === 'usb';
    for (const tab of document.querySelectorAll('.conn-tab')) {
        const active = tab.dataset.tab === type;
        tab.classList.toggle('active', active);
        tab.setAttribute('aria-pressed', active);
    }
    document.getElementById('usb-connection').hidden = !usb || !navigator.requestMIDIAccess;
    document.getElementById('ble-connection').hidden = usb || !navigator.bluetooth;
    document.getElementById('dismiss-midi-not-supported').hidden = !usb || !!navigator.requestMIDIAccess;
    document.getElementById('ble-not-supported').hidden = usb || !!navigator.bluetooth;
}

// =====================================================================
// MIDI Utilities (USB + BLE)
// =====================================================================

// Send raw MIDI bytes - works with both USB and BLE
function currentOutput() {
    return connectionType === 'ble' ? bleOutput : connectionType === 'usb' ? midiOutput : null;
}

function sendMidi(bytes, output = currentOutput()) {
    if (!output || output.state === 'disconnected') return false;
    if (output.characteristic) {
        // BLE MIDI format: header + timestamp + midi bytes
        const timestamp = Date.now() & 0x1FFF;
        const header = 0x80 | ((timestamp >> 7) & 0x3F);
        const timestampLow = 0x80 | (timestamp & 0x7F);
        const packet = new Uint8Array([header, timestampLow, ...bytes]);
        // GATT permits one pending write. Never deliver old clicks to a new port.
        output.writes = output.writes.then(() => {
            if (output.state !== 'disconnected') {
                return output.characteristic.writeValueWithoutResponse(packet);
            }
        }).catch(err => log('Bluetooth write failed — ' + err.message));
        return true;
    }
    output.send(bytes);
    return true;
}

function sendCC(cc, value, channel = 1) {
    const status = 0xB0 | (channel - 1);
    if (sendMidi([status, cc, Math.min(MIDI.MAX, Math.max(MIDI.MIN, value))])) {
        log(`CC ${cc} = ${value} (ch ${channel})`);
    }
}

function sendPitchBend(value, channel = 1) {
    const bent = value + MIDI.PITCH_OFFSET;
    const lsb = bent & 0x7F;
    const msb = (bent >> 7) & 0x7F;
    const status = 0xE0 | (channel - 1);
    if (sendMidi([status, lsb, msb])) {
        log(`Pitch Bend = ${value}`);
    }
}

// Saved values are local hints. Reopening a port must never change the mix.
function selectTransport(type) {
    connectionType = type;
    updateLoopState('unknown');
    document.querySelector('.destination').classList.toggle('online', !!type);
    document.getElementById('control-destination').textContent = type === 'ble'
        ? 'Bluetooth' : type === 'usb' ? 'USB' : 'Offline';
}

// =====================================================================
// Logging
// =====================================================================

function log(msg) {
    const logEl = document.getElementById('log');
    const time = new Date().toLocaleTimeString();
    const entry = document.createElement('div');
    entry.className = 'entry';
    for (const [name, value] of [['time', time], ['msg', msg]]) {
        const span = document.createElement('span');
        span.className = name;
        span.textContent = value;
        entry.appendChild(span);
    }
    logEl.insertBefore(entry, logEl.firstChild);
    while (logEl.children.length > 50) {
        logEl.removeChild(logEl.lastChild);
    }
}

// =====================================================================
// Transport State
// =====================================================================

// Logarithmic slider: slider 0-100% maps to CC values
// Ticks adjusted for thumb offset
const ROCKER_MAP = [
    { pct: 0, cc: TP7.SPEED_MAX_REW },
    { pct: 28, cc: 48 },
    { pct: 40, cc: TP7.SPEED_REW_1X },
    { pct: 50, cc: TP7.SPEED_STOP },
    { pct: 60, cc: TP7.SPEED_FWD_1X },
    { pct: 69, cc: 80 },
    { pct: 100, cc: TP7.SPEED_MAX_FWD }
];

function sliderToCC(pct) {
    for (let i = 0; i < ROCKER_MAP.length - 1; i++) {
        if (pct <= ROCKER_MAP[i + 1].pct) {
            const t = (pct - ROCKER_MAP[i].pct) / (ROCKER_MAP[i + 1].pct - ROCKER_MAP[i].pct);
            return Math.round(ROCKER_MAP[i].cc + t * (ROCKER_MAP[i + 1].cc - ROCKER_MAP[i].cc));
        }
    }
    return MIDI.MAX;
}

function ccToSlider(cc) {
    for (let i = 0; i < ROCKER_MAP.length - 1; i++) {
        if (cc <= ROCKER_MAP[i + 1].cc) {
            const t = (cc - ROCKER_MAP[i].cc) / (ROCKER_MAP[i + 1].cc - ROCKER_MAP[i].cc);
            return ROCKER_MAP[i].pct + t * (ROCKER_MAP[i + 1].pct - ROCKER_MAP[i].pct);
        }
    }
    return 100;
}

function updateTransportState(value) {
    state.transport = value;

    document.getElementById('speed-slider').value = ccToSlider(value);
    document.getElementById('speed-value').textContent = `CC 18 · ${value}`;

    document.querySelectorAll('.transport-btn[data-speed]').forEach(btn => {
        btn.classList.toggle('active', parseInt(btn.dataset.speed) === value);
    });

    // Update rocker preset buttons
    document.querySelectorAll('.rocker-preset').forEach(btn => {
        btn.classList.toggle('active', parseInt(btn.dataset.val) === value);
    });

    const stateEl = document.getElementById('transport-state');
    const rockerStateEl = document.getElementById('rocker-state');
    let stateName, stateClass, rockerSpeed;

    // Calculate rocker speed multiplier
    // Formula: speed = (value - SPEED_STOP) / 4
    // 64 = 0x (stop), 68 = +1x, 60 = -1x, 0 = -16x, 127 = +15.75x
    const speedMult = (value - TP7.SPEED_STOP) / 4;
    if (value === TP7.SPEED_STOP) {
        rockerSpeed = '0x';
    } else {
        rockerSpeed = speedMult > 0 ? `+${speedMult.toFixed(2)}x` : `${speedMult.toFixed(2)}x`;
    }

    if (value === TP7.SPEED_STOP) {
        stateName = 'Stop';
        stateClass = 'stopped';
    } else if (value < TP7.SPEED_STOP) {
        stateName = 'Rewind';
        stateClass = 'rewinding';
    } else {
        stateName = value === TP7.SPEED_FWD_1X ? 'Play' : 'Forward';
        stateClass = value === TP7.SPEED_FWD_1X ? 'playing' : 'forwarding';
    }

    if (document.getElementById('playmode-comp').checked) {
        const speed = speedMult + 1;
        stateName = speed === 0 ? 'Stop' : speed === 1 ? 'Play'
            : speed < 0 ? 'Rewind' : 'Forward';
        stateClass = speed === 0 ? 'stopped' : speed < 0 ? 'rewinding'
            : speed === 1 ? 'playing' : 'forwarding';
        rockerSpeed = (speed > 0 ? '+' : '') + speed.toFixed(2) + 'x';
    }
    stateEl.textContent = stateName;
    stateEl.className = 'transport-state ' + stateClass;
    rockerStateEl.textContent = rockerSpeed;
    document.getElementById('speed-slider').setAttribute('aria-valuetext', rockerSpeed);
}

function updatePitchDisplay(pitch) {
    // PITCH_MIN = x0.25 (slowest), 0 = x1, PITCH_MAX = x2
    // Asymmetric: negative side 0.25-1, positive side 1-2
    let multiplier;
    if (pitch < 0) {
        multiplier = 1 + (pitch / MIDI.PITCH_OFFSET) * 0.75;
    } else {
        multiplier = 1 + (pitch / MIDI.PITCH_OFFSET);
    }
    const multiplierStr = `x${multiplier.toFixed(2)}`;
    document.getElementById('speed-multiplier').textContent = multiplierStr;
    document.getElementById('pitch-bend').setAttribute('aria-valuetext', multiplierStr);
    document.querySelectorAll('.pitch-preset').forEach(btn => {
        btn.classList.toggle('active', Number(btn.dataset.pitch) === pitch);
    });
    document.getElementById('pitch-value').textContent = `Pitch · ${pitch}`;
}

function setTransport(value) {
    const playbackMode = document.getElementById('playmode-comp').checked;
    sendCC(TP7.CC_TRANSPORT, value);

    if (playbackMode) {
        const pitchSlider = document.getElementById('pitch-bend');
        if (value === TP7.SPEED_STOP) {
            // "Play" button in playback mode: reset pitch to 0
            sendPitchBend(MIDI.MIN);
            pitchSlider.value = MIDI.MIN;
            document.getElementById('pitch-manual').value = MIDI.MIN;
            updatePitchDisplay(MIDI.MIN);
        } else {
            // Other buttons: add pitch compensation
            sendPitchBend(TP7.STOP_COMPENSATION_PITCH);
            pitchSlider.value = TP7.STOP_COMPENSATION_PITCH;
            document.getElementById('pitch-manual').value = TP7.STOP_COMPENSATION_PITCH;
            updatePitchDisplay(TP7.STOP_COMPENSATION_PITCH);
        }
    }
    updateTransportState(value);
    document.getElementById('rocker-manual').value = value;
}

// =====================================================================
// Loop State
// =====================================================================

function updateLoopState(newState) {
    state.loopState = newState;

    const offBtn = document.getElementById('loop-off');
    const inBtn = document.getElementById('loop-in');
    const outBtn = document.getElementById('loop-out');
    const statusEl = document.getElementById('loop-status');

    inBtn.disabled = newState === 'in' || newState === 'out';
    outBtn.disabled = newState !== 'in';
    // Reset all buttons
    offBtn.className = 'toggle-btn';
    inBtn.className = 'toggle-btn';
    outBtn.className = 'toggle-btn';

    switch (newState) {
        case 'unknown':
            statusEl.className = 'loop-status idle';
            statusEl.textContent = 'Loop state unknown';
            break;
        case 'off':
            offBtn.classList.add('active');
            statusEl.className = 'loop-status idle';
            statusEl.textContent = 'No loop set';
            break;
        case 'in':
            inBtn.classList.add('loop-in');
            statusEl.className = 'loop-status in-set';
            statusEl.textContent = 'In set. Select Out to finish.';
            break;
        case 'out':
            inBtn.classList.add('loop-in');
            outBtn.classList.add('loop-out');
            // Both locked - only Off can be clicked
            statusEl.className = 'loop-status active';
            statusEl.textContent = 'Loop active. Select Off to clear.';
            break;
    }
}

function handleLoopClick(mode) {
    if (mode === 0) {
        // Off - always allowed
        sendCC(TP7.CC_LOOP, 0);
        updateLoopState('off');
    } else if (mode === 1) {
        // In - only allowed when off
        if (state.loopState === 'off' || state.loopState === 'unknown') {
            sendCC(TP7.CC_LOOP, 1);
            updateLoopState('in');
        } else {
            log('Cannot change IN - clear loop first with OFF');
        }
    } else if (mode === 2) {
        // Out - only allowed when in is set
        if (state.loopState === 'in') {
            sendCC(TP7.CC_LOOP, 2);
            updateLoopState('out');
        } else if (state.loopState === 'out') {
            log('Loop already active - click OFF to clear');
        } else {
            log('Set Loop IN first');
        }
    }
}

// =====================================================================
// Channel Strips (Mixer)
// =====================================================================

function createChannelStrips() {
    const container = document.getElementById('channel-strips');
    container.innerHTML = '';

    // Stereo tracks controlled via MIDI channels 1-6
    for (let track = 1; track <= TP7.STEREO_TRACKS; track++) {
        const strip = document.createElement('div');
        strip.className = 'channel-strip';
        strip.dataset.channel = track;
        strip.setAttribute('role', 'group');
        strip.setAttribute('aria-label', `Track ${track}`);
        strip.innerHTML = `
            <div class="ch-label">Track ${track}</div>
            <div class="ch-value">100%</div>
            <div class="fader-container">
                <div class="fader-scale">
                    <span>— 100</span>
                    <span>— 75</span>
                    <span>— 50</span>
                    <span>— 25</span>
                    <span>— 0</span>
                </div>
                <div class="fader-track">
                    <input type="range" class="vol-slider" aria-label="Track ${track} volume" aria-orientation="vertical" min="0" max="127" value="127">
                </div>
            </div>
            <button class="mute-btn">Mute</button>
        `;
        container.appendChild(strip);

        const slider = strip.querySelector('.vol-slider');
        const valueDisplay = strip.querySelector('.ch-value');
        const muteBtn = strip.querySelector('.mute-btn');

        slider.addEventListener('input', () => {
            const pct = Math.round((slider.value / MIDI.MAX) * 100);
            valueDisplay.textContent = pct + '%';
            sendCC(TP7.CC_VOLUME, parseInt(slider.value), track);
        });

        muteBtn.addEventListener('click', () => {
            muteBtn.classList.toggle('active');
            const muted = muteBtn.classList.contains('active');
            muteBtn.textContent = muted ? 'Unmute' : 'Mute';
            sendCC(TP7.CC_MUTE, muted ? MIDI.ON : MIDI.OFF, track);
        });
    }
}

// =====================================================================
// Input Gain Controls
// =====================================================================

function createGainControls() {
    const container = document.getElementById('gain-controls');
    container.innerHTML = '';

    // Convert MIDI value (0-127) to dB (0-42)
    function midiToDb(val) {
        return Math.round((val / MIDI.MAX) * TP7.MAX_GAIN_DB);
    }

    for (let input = 1; input <= TP7.INPUT_CHANNELS; input++) {
        const group = document.createElement('div');
        group.className = 'control-group';
        group.innerHTML = `
            <div class="gain-control">
                <div class="gain-header">
                    <label for="gain-${input}">Input ${input}</label>
                    <span class="gain-value">0dB</span>
                </div>
                <div class="gain-slider-container">
                    <div class="gain-scale">
                        <span>0dB</span>
                        <span>21dB</span>
                        <span>42dB</span>
                    </div>
                    <input type="range" id="gain-${input}" class="gain-slider" data-input="${input}" min="0" max="127" value="0">
                </div>
                <div class="gain-buttons">
                    <button class="gain-min" data-input="${input}">0dB</button>
                    <button class="gain-mid" data-input="${input}">21dB</button>
                    <button class="gain-max" data-input="${input}">42dB</button>
                </div>
            </div>
        `;
        container.appendChild(group);

        const slider = group.querySelector('.gain-slider');
        const valueDisplay = group.querySelector('.gain-value');

        slider.addEventListener('input', () => {
            const db = midiToDb(slider.value);
            valueDisplay.textContent = db + 'dB';
            sendCC(TP7.CC_GAIN, parseInt(slider.value), input);
        });

        group.querySelector('.gain-min').addEventListener('click', () => {
            slider.value = MIDI.MIN;
            valueDisplay.textContent = '0dB';
            sendCC(TP7.CC_GAIN, MIDI.MIN, input);
        });

        group.querySelector('.gain-mid').addEventListener('click', () => {
            slider.value = MIDI.CENTER;
            valueDisplay.textContent = `${Math.round(TP7.MAX_GAIN_DB / 2)}dB`;
            sendCC(TP7.CC_GAIN, MIDI.CENTER, input);
        });

        group.querySelector('.gain-max').addEventListener('click', () => {
            slider.value = MIDI.MAX;
            valueDisplay.textContent = `${TP7.MAX_GAIN_DB}dB`;
            sendCC(TP7.CC_GAIN, MIDI.MAX, input);
        });
    }
}

// =====================================================================
// Cue Markers
// =====================================================================

function createCueButtons() {
    releaseCues();
    const grid = document.getElementById('cue-grid');
    grid.innerHTML = '';

    for (let i = 0; i < state.cueCount; i++) {
        // Leave a scrollable strip between banks. A swipe on a pad holds the note.
        if (i > 0 && i % TP7.CUE_STEP === 0) {
            const divider = document.createElement('div');
            divider.className = 'cue-bank';
            divider.textContent = `Cues ${i}–${i + TP7.CUE_STEP - 1}`;
            grid.appendChild(divider);
        }
        const btn = document.createElement('button');
        btn.className = 'cue-btn';
        btn.dataset.note = i;
        btn.setAttribute('aria-label', `Cue ${i}`);
        btn.innerHTML = `${i}<span class="cue-indicator"></span>`;

        if (state.cues.has(i)) {
            btn.classList.add('set');
        }

        btn.addEventListener('pointerdown', event => {
            if (event.button !== 0) return;
            btn.setPointerCapture(event.pointerId);
            holdCue(event.pointerId, i, btn);
        });
        for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
            btn.addEventListener(type, event => releaseCue(event.pointerId));
        }
        // Browsers dispatch a click with zero detail for keyboard or assistive activation.
        btn.addEventListener('click', event => {
            if (event.detail !== 0) return;
            holdCue('click', i, btn);
            releaseCue('click');
        });
        grid.appendChild(btn);
    }
}

function holdCue(key, note, btn) {
    if (heldCues.has(key)) return;
    const output = currentOutput();
    // All cue pads use MIDI channel 1. Multiple gestures can hold the same note.
    const cue = [...heldCues.values()].find(c => c.output === output && c.note === note);
    if (cue) {
        heldCues.set(key, cue);
        return;
    }
    heldCues.set(key, { note, output, btn });
    btn.classList.add('held');
    if (sendMidi([0x90, note, 100], output)) log(`Cue ${note}`);

    // Flash animation
    btn.classList.remove('triggered');
    void btn.offsetWidth; // Force reflow to restart animation
    btn.classList.add('triggered');
    setTimeout(() => btn.classList.remove('triggered'), 300);

    if (state.cueRecMode) {
        // Recording a cue marker
        state.cues.add(note);
        btn.classList.add('set');
        btn.dispatchEvent(new Event('input', { bubbles: true }));
    }
}

function releaseCue(key, send = true) {
    const cue = heldCues.get(key);
    if (!cue) return;
    heldCues.delete(key);
    if ([...heldCues.values()].includes(cue)) return;
    cue.btn.classList.remove('held');
    if (send) sendMidi([0x80, cue.note, 0], cue.output);
}

function releaseCues(output, send = true) {
    for (const [key, cue] of heldCues) {
        if (output === undefined || cue.output === output) releaseCue(key, send);
    }
}

function clearAllCues() {
    state.cues = new Set();
    // Remove set class from all existing buttons in the grid
    const grid = document.getElementById('cue-grid');
    if (grid) {
        grid.querySelectorAll('.cue-btn').forEach(btn => {
            btn.classList.remove('set');
        });
    }
    log('Cleared local cue markers');
}

// =====================================================================
// Connection Management
// =====================================================================

async function initMIDI() {
    try {
        midiAccess = await navigator.requestMIDIAccess({ sysex: false });
        refreshOutputs();
        midiAccess.onstatechange = refreshOutputs;
        log('MIDI access granted');
    } catch (err) {
        log('MIDI access denied: ' + err.message);
        updateStatus('disconnected', 'MIDI Access Denied');
    }
}

function refreshOutputs() {
    const outSelect = document.getElementById('midi-output');
    if (!midiAccess) return;
    const pendingId = outSelect.value;
    const outputs = [...midiAccess.outputs.values()].filter(port => port.state !== 'disconnected');
    if (midiOutput && !outputs.includes(midiOutput)) {
        releaseCues(midiOutput, false);
        midiOutput = null;
        if (connectionType === 'usb') selectTransport(null);
        updateStatus('disconnected', 'USB output disconnected');
    }
    outSelect.replaceChildren(new Option(outputs.length ? 'Select output' : 'No outputs', ''));
    for (const output of outputs) {
        const duplicate = outputs.some(other => other !== output && other.name === output.name);
        const label = duplicate ? `${output.name} (${output.id})` : output.name || output.id;
        outSelect.add(new Option(label, output.id));
    }
    outSelect.value = midiOutput?.id || pendingId;
    if (!outSelect.value) outSelect.value = '';
    if (midiOutput && connectionType === 'usb') {
        updateStatus('connected', `USB: ${outSelect.selectedOptions[0].text}`);
        return;
    }
    const recorders = outputs.filter(port => port.name?.toLowerCase().includes('tp-7'));
    if (!connectionType && recorders.length === 1 && (!lastUsbId || recorders[0].id === lastUsbId)) {
        outSelect.value = recorders[0].id;
        connect({ automatic: true });
    } else {
        updateConnectButton();
    }
}

function connect({ automatic = false } = {}) {
    const outSelect = document.getElementById('midi-output');
    const outputId = outSelect.value;

    if (!outputId) {
        log('Please select a MIDI output');
        return;
    }

    const output = midiAccess?.outputs.get(outputId);
    if (!output || output.state === 'disconnected') {
        refreshOutputs();
        return;
    }
    if (!automatic) usbChoiceVersion++;
    if (connectionType === 'ble') disconnectBLE();
    if (midiOutput !== output) releaseCues(midiOutput);
    midiOutput = output;
    lastUsbId = output.id;
    selectTransport('usb');
    outSelect.value = outputId;
    const label = outSelect.selectedOptions[0].text;
    updateStatus('connected', `USB: ${label}`);
    log(`Connected to ${label}`);
}

function updateStatus(statusState, text) {
    const statusEl = document.getElementById('status');
    const statusText = document.getElementById('status-text');
    statusEl.className = statusState;
    statusText.textContent = text;
    updateConnectButton();
}

function updateConnectButton() {
    const connectBtn = document.getElementById('connect-btn');
    const selected = document.getElementById('midi-output').value;
    const active = connectionType === 'usb' && midiOutput?.id === selected;
    connectBtn.classList.toggle('connected', active);
    connectBtn.disabled = !selected || active;
    connectBtn.textContent = active ? 'Connected' : 'Connect';
}

// =====================================================================
// BLE MIDI Connection
// =====================================================================

async function connectBLE() {
    if (!navigator.bluetooth) {
        log('Web Bluetooth not supported');
        return;
    }

    const button = document.getElementById('ble-connect-btn');
    if (button.disabled || connectionType === 'ble') return;
    button.disabled = true;
    const choiceAtStart = usbChoiceVersion;
    let device;
    try {
        updateBLEStatus('connecting', 'Scanning...');
        log('Scanning for BLE MIDI devices...');

        device = await navigator.bluetooth.requestDevice({
            filters: [
                { services: [BLE_MIDI_SERVICE] },
                { namePrefix: 'TP-7' }
            ],
            optionalServices: [BLE_MIDI_SERVICE]
        });

        if (usbChoiceVersion !== choiceAtStart) return;
        updateBLEStatus('connecting', 'Connecting...');
        const server = await device.gatt.connect();
        if (usbChoiceVersion !== choiceAtStart) return;

        const service = await server.getPrimaryService(BLE_MIDI_SERVICE);
        if (usbChoiceVersion !== choiceAtStart) return;
        const characteristic = await service.getCharacteristic(BLE_MIDI_CHARACTERISTIC);
        if (usbChoiceVersion !== choiceAtStart) return;
        bleDevice = device;
        bleDevice.addEventListener('gattserverdisconnected', onBLEDisconnected);
        releaseCues(currentOutput());
        bleOutput = { characteristic, writes: Promise.resolve(), state: 'connected' };
        selectTransport('ble');
        updateStatus('disconnected', midiOutput ? 'USB on standby' : 'Disconnected');
        updateBLEStatus('connected', `BLE: ${bleDevice.name}`);
        log(`Connected to ${bleDevice.name} via Bluetooth`);

        document.getElementById('ble-connect-btn').style.display = 'none';
        document.getElementById('ble-disconnect-btn').style.display = 'inline-block';

    } catch (err) {
        if (usbChoiceVersion !== choiceAtStart) return;
        if (bleDevice) disconnectBLE();
        console.error('BLE connection error:', err);
        updateBLEStatus('disconnected', 'Connection failed');
        log(`BLE Error: ${err.message}`);
    } finally {
        if (device !== bleDevice && device?.gatt.connected) device.gatt.disconnect();
        if (usbChoiceVersion !== choiceAtStart) updateBLEStatus('disconnected', 'Disconnected');
        button.disabled = false;
    }
}

function disconnectBLE() {
    const device = bleDevice;
    const output = bleOutput;
    if (output) releaseCues(output);
    onBLEDisconnected();
    // Finish queued releases on the old characteristic before closing GATT.
    (output?.writes || Promise.resolve()).then(() => {
        if (output) output.state = 'disconnected';
        if (bleDevice !== device && device?.gatt.connected) device.gatt.disconnect();
    });
}

function onBLEDisconnected(event) {
    if (event && event.target !== bleDevice) return;
    if (event && bleOutput) {
        bleOutput.state = 'disconnected';
        releaseCues(bleOutput, false);
    }
    bleDevice?.removeEventListener('gattserverdisconnected', onBLEDisconnected);
    bleDevice = null;
    bleOutput = null;
    if (connectionType === 'ble') {
        if (midiOutput && midiOutput.state !== 'disconnected') {
            selectTransport('usb');
            refreshOutputs();
        } else {
            midiOutput = null;
            selectTransport(null);
            refreshOutputs();
        }
    }
    updateBLEStatus('disconnected', 'Disconnected');
    log('BLE disconnected');

    document.getElementById('ble-connect-btn').style.display = 'inline-block';
    document.getElementById('ble-disconnect-btn').style.display = 'none';
}

function updateBLEStatus(statusState, text) {
    const statusEl = document.getElementById('ble-status');
    const statusText = document.getElementById('ble-status-text');
    statusEl.className = statusState;
    statusText.textContent = text;
}

// =====================================================================
// UI Event Handlers
// =====================================================================

document.addEventListener('DOMContentLoaded', () => {
    showConnectionTab(!navigator.requestMIDIAccess && navigator.bluetooth ? 'ble' : 'usb');
    updateConnectButton();
    if (navigator.requestMIDIAccess) initMIDI();
    createChannelStrips();
    createGainControls();
    createCueButtons();

    // Send All mixer values
    document.getElementById('mixer-send-all').addEventListener('click', () => {
        document.querySelectorAll('.channel-strip').forEach((strip, i) => {
            const ch = i + 1;
            const slider = strip.querySelector('.vol-slider');
            const muteBtn = strip.querySelector('.mute-btn');
            const muted = muteBtn.classList.contains('active');
            sendCC(TP7.CC_VOLUME, parseInt(slider.value), ch);
            sendCC(TP7.CC_MUTE, muted ? MIDI.ON : MIDI.OFF, ch);
        });
        log('Sent all mixer values');
    });

    // Reset mixer
    document.getElementById('mixer-reset').addEventListener('click', () => {
        document.querySelectorAll('.channel-strip').forEach((strip, i) => {
            const ch = i + 1;
            const slider = strip.querySelector('.vol-slider');
            const valueDisplay = strip.querySelector('.ch-value');
            const muteBtn = strip.querySelector('.mute-btn');
            slider.value = MIDI.MAX;
            valueDisplay.textContent = '100%';
            muteBtn.classList.remove('active');
            muteBtn.textContent = 'Mute';
            sendCC(TP7.CC_VOLUME, MIDI.MAX, ch);
            sendCC(TP7.CC_MUTE, MIDI.OFF, ch);
        });
        log('Mixer reset to defaults');
    });

    // Connection tabs
    document.querySelectorAll('.conn-tab').forEach(tab => {
        tab.addEventListener('click', () => showConnectionTab(tab.dataset.tab));
    });

    // USB Connection buttons
    document.getElementById('connect-btn').addEventListener('click', () => connect());
    document.getElementById('midi-output').addEventListener('change', updateConnectButton);
    document.getElementById('refresh-btn').addEventListener('click', () => {
        if (midiAccess) refreshOutputs();
        else initMIDI();
    });

    // BLE Connection buttons
    document.getElementById('ble-connect-btn').addEventListener('click', connectBLE);
    document.getElementById('ble-disconnect-btn').addEventListener('click', disconnectBLE);

    // Playback mode checkbox - remaps button labels/icons and adds compensation
    document.getElementById('playmode-comp').addEventListener('change', (e) => {
        updatePlaybackModeUI(e.target.checked);
        updateTransportState(state.transport);

        // Set pitch based on mode AND current transport state
        if (e.target.checked) {
            // If current transport is "Play" (64), pitch stays 0, else +708
            if (state.transport === TP7.SPEED_STOP) {
                document.getElementById('pitch-bend').value = MIDI.MIN;
                document.getElementById('pitch-manual').value = MIDI.MIN;
                updatePitchDisplay(MIDI.MIN);
                sendPitchBend(MIDI.MIN);
            } else {
                document.getElementById('pitch-bend').value = TP7.STOP_COMPENSATION_PITCH;
                document.getElementById('pitch-manual').value = TP7.STOP_COMPENSATION_PITCH;
                updatePitchDisplay(TP7.STOP_COMPENSATION_PITCH);
                sendPitchBend(TP7.STOP_COMPENSATION_PITCH);
            }
        } else {
            document.getElementById('pitch-bend').value = MIDI.MIN;
            document.getElementById('pitch-manual').value = MIDI.MIN;
            updatePitchDisplay(MIDI.MIN);
            sendPitchBend(MIDI.MIN);
        }
    });

    function updatePlaybackModeUI(playbackMode) {
        function setButton(id, icon, label) {
            const button = document.getElementById(id);
            button.querySelector('use').setAttribute('href', '#' + icon);
            button.title = label;
            button.setAttribute('aria-label', label);
        }
        document.getElementById('btn-play').classList.toggle('is-double', playbackMode);
        setButton('btn-rew', playbackMode ? 'stop' : 'rew', playbackMode ? 'Stop' : 'Rewind');
        setButton('btn-stop', playbackMode ? 'play' : 'stop', playbackMode ? 'Play' : 'Stop');
        setButton('btn-play', playbackMode ? 'fast-fwd' : 'play', playbackMode ? 'Double speed' : 'Play');
        // Presets and tick marks must describe the same CC as the readout.
        document.querySelectorAll('#section-rocker [data-val]').forEach(button => {
            const speed = (Number(button.dataset.val) - TP7.SPEED_STOP) / 4 + Number(playbackMode);
            button.textContent = speed === 0 ? '0' : (speed > 0 ? '+' : '') + speed + 'x';
            button.classList.toggle('center-mark', speed === 0);
        });
    }

    // Transport buttons
    document.querySelectorAll('.transport-btn[data-speed]').forEach(btn => {
        btn.addEventListener('click', () => {
            setTransport(parseInt(btn.dataset.speed));
        });
    });

    // Speed slider (logarithmic 0-100% -> CC 0-127)
    const speedSlider = document.getElementById('speed-slider');
    speedSlider.addEventListener('input', () => {
        setTransport(sliderToCC(parseFloat(speedSlider.value)));
    });

    for (const marker of document.querySelectorAll('#rocker-scale button')) {
        marker.style.left = ccToSlider(Number(marker.dataset.val)) + '%';
        marker.addEventListener('click', () => {
            setTransport(parseInt(marker.dataset.val));
        });
    }

    // Pitch bend / Speed modifier
    const pitchSlider = document.getElementById('pitch-bend');

    function setPitch(pitch) {
        pitch = Math.max(MIDI.PITCH_MIN, Math.min(MIDI.PITCH_MAX, pitch));
        pitchSlider.value = pitch;
        document.getElementById('pitch-manual').value = pitch;
        updatePitchDisplay(pitch);
        sendPitchBend(pitch);
        // Note: playback mode stays on even if pitch is changed manually
    }

    pitchSlider.addEventListener('input', () => {
        setPitch(parseInt(pitchSlider.value));
    });

    // Pitch preset buttons
    document.querySelectorAll('.pitch-preset').forEach(btn => {
        btn.addEventListener('click', () => {
            setPitch(parseInt(btn.dataset.pitch));
        });
    });

    // Rocker preset buttons
    document.querySelectorAll('.rocker-preset').forEach(btn => {
        btn.addEventListener('click', () => {
            setTransport(parseInt(btn.dataset.val));
        });
    });

    // Manual pitch input
    document.getElementById('pitch-manual-apply').addEventListener('click', () => {
        const val = parseInt(document.getElementById('pitch-manual').value);
        if (!isNaN(val) && val >= MIDI.PITCH_MIN && val <= MIDI.PITCH_MAX) {
            setPitch(val);
        }
    });

    document.getElementById('pitch-manual').addEventListener('keypress', (e) => {
        if (e.key === 'Enter') {
            document.getElementById('pitch-manual-apply').click();
        }
    });

    // Manual rocker input
    document.getElementById('rocker-manual-apply').addEventListener('click', () => {
        const val = parseInt(document.getElementById('rocker-manual').value);
        if (!isNaN(val) && val >= MIDI.MIN && val <= MIDI.MAX) {
            setTransport(val);
        }
    });

    document.getElementById('rocker-manual').addEventListener('keypress', (e) => {
        if (e.key === 'Enter') {
            document.getElementById('rocker-manual-apply').click();
        }
    });

    // Pitch scale markers
    document.querySelectorAll('.pitch-scale button').forEach(marker => {
        marker.addEventListener('click', () => {
            setPitch(parseInt(marker.dataset.pitch));
        });
    });

    // Initialize display
    updatePitchDisplay(0);

    // Loop mode buttons
    document.getElementById('loop-off').addEventListener('click', () => handleLoopClick(0));
    document.getElementById('loop-in').addEventListener('click', () => handleLoopClick(1));
    document.getElementById('loop-out').addEventListener('click', () => handleLoopClick(2));

    // Cue rec mode
    const cueRecOff = document.getElementById('cue-rec-off');
    const cueRecOn = document.getElementById('cue-rec-on');

    function setCueRecMode(enabled) {
        state.cueRecMode = enabled;
        cueRecOff.classList.toggle('active', !enabled);
        cueRecOn.classList.toggle('active', enabled);
        cueRecOn.classList.toggle('rec-active', enabled);
        cueRecOn.setAttribute('aria-pressed', enabled);
        cueRecOff.setAttribute('aria-pressed', !enabled);
        sendCC(TP7.CC_CUE_REC, enabled ? MIDI.ON : MIDI.OFF);
    }
    cueRecOff.addEventListener('click', () => setCueRecMode(false));
    cueRecOn.addEventListener('click', () => setCueRecMode(true));

    // Clear cues
    document.getElementById('cue-clear-all').addEventListener('click', () => {
        clearAllCues();
        saveControlState();
    });

    // Cue count control
    document.getElementById('cue-count-apply').addEventListener('click', () => {
        const input = document.getElementById('cue-count');
        if (!Number.isFinite(input.valueAsNumber)) {
            input.value = state.cueCount;
            return;
        }
        let count = input.valueAsNumber;
        // Round to nearest multiple of CUE_STEP
        count = Math.round(count / TP7.CUE_STEP) * TP7.CUE_STEP;
        count = Math.max(TP7.CUE_MIN, Math.min(TP7.CUE_MAX, count));
        input.value = count;
        state.cueCount = count;
        createCueButtons();
        saveControlState();
        log(`Cue count set to ${count}`);
    });

    document.getElementById('cue-count').addEventListener('keydown', event => {
        if (event.key === 'Enter') document.getElementById('cue-count-apply').click();
    });

    // Initialize states
    updatePlaybackModeUI(false);
    updateTransportState(TP7.SPEED_STOP);
    updateLoopState('unknown');

    // Edit Layout Mode
    const editToggle = document.getElementById('edit-layout-toggle');
    let editMode = false;

    editToggle.addEventListener('click', () => {
        editMode = !editMode;
        editToggle.classList.toggle('active', editMode);
        editToggle.querySelector('span').textContent = editMode ? 'Done' : 'Layout';
        editToggle.setAttribute('aria-pressed', editMode);
        document.getElementById('app').classList.toggle('editing', editMode);
        if (editMode) releaseCues();
        toggleDraggable(editMode);
    });

    // Clear state button
    document.getElementById('clear-state-btn').addEventListener('click', () => {
        if (confirm('Clear all saved state (layout, mixer, gain settings)?')) {
            localStorage.removeItem('tp7-control-state');
            localStorage.removeItem('tp7-layout-order');
            location.reload();
        }
    });

    function toggleDraggable(enabled) {
        const sections = document.querySelectorAll('#app > .section');
        sections.forEach((section, index) => {
            if (enabled) {
                section.classList.add('draggable');
                section.draggable = true;
                section.dataset.index = index;

                // Add reorder controls if not present
                if (!section.querySelector('.section-reorder')) {
                    const controls = document.createElement('div');
                    controls.className = 'section-reorder';
                    controls.innerHTML = `
                        <button class="move-btn move-up" title="Move up">▲</button>
                        <button class="move-btn move-down" title="Move down">▼</button>
                        <span class="drag-handle">⋮⋮</span>
                    `;
                    const name = section.querySelector('h2').firstChild.textContent.trim();
                    controls.querySelector('.move-up').setAttribute('aria-label', `Move ${name} up`);
                    controls.querySelector('.move-down').setAttribute('aria-label', `Move ${name} down`);
                    section.appendChild(controls);

                    controls.querySelector('.move-up').addEventListener('click', (e) => {
                        e.stopPropagation();
                        const prev = section.previousElementSibling;
                        if (prev && prev.classList.contains('section')) {
                            prev.before(section);
                            saveLayoutOrder();
                            updateMoveButtons();
                        }
                    });

                    controls.querySelector('.move-down').addEventListener('click', (e) => {
                        e.stopPropagation();
                        const next = section.nextElementSibling;
                        if (next && next.classList.contains('section')) {
                            next.after(section);
                            saveLayoutOrder();
                            updateMoveButtons();
                        }
                    });
                }
            } else {
                section.classList.remove('draggable', 'drag-over');
                section.draggable = false;
                // Remove reorder controls
                const controls = section.querySelector('.section-reorder');
                if (controls) controls.remove();
            }
        });
        if (enabled) updateMoveButtons();
    }

    function updateMoveButtons() {
        const sections = Array.from(document.querySelectorAll('#app > .section'));
        sections.forEach((section, i) => {
            const upBtn = section.querySelector('.move-up');
            const downBtn = section.querySelector('.move-down');
            if (upBtn) upBtn.disabled = i === 0;
            if (downBtn) downBtn.disabled = i === sections.length - 1;
        });
    }

    // Drag and Drop handlers
    let draggedEl = null;

    document.getElementById('app').addEventListener('dragstart', (e) => {
        if (!editMode || !e.target.classList.contains('section')) return;
        draggedEl = e.target;
        e.target.classList.add('dragging');
        e.dataTransfer.effectAllowed = 'move';
    });

    document.getElementById('app').addEventListener('dragend', (e) => {
        if (!editMode || !e.target.classList.contains('section')) return;
        e.target.classList.remove('dragging');
        document.querySelectorAll('.section.drag-over').forEach(el => el.classList.remove('drag-over'));
        draggedEl = null;
        saveLayoutOrder();
    });

    document.getElementById('app').addEventListener('dragover', (e) => {
        if (!editMode) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';

        const section = e.target.closest('.section');
        if (section && section !== draggedEl) {
            document.querySelectorAll('.section.drag-over').forEach(el => el.classList.remove('drag-over'));
            section.classList.add('drag-over');
        }
    });

    document.getElementById('app').addEventListener('drop', (e) => {
        if (!editMode) return;
        e.preventDefault();

        const dropTarget = e.target.closest('.section');
        if (dropTarget && draggedEl && dropTarget !== draggedEl) {
            const app = document.getElementById('app');
            const sections = Array.from(app.querySelectorAll('.section'));
            const draggedIdx = sections.indexOf(draggedEl);
            const dropIdx = sections.indexOf(dropTarget);

            if (draggedIdx < dropIdx) {
                dropTarget.after(draggedEl);
            } else {
                dropTarget.before(draggedEl);
            }
        }

        document.querySelectorAll('.section.drag-over').forEach(el => el.classList.remove('drag-over'));
    });

    function saveLayoutOrder() {
        const sections = document.querySelectorAll('#app > .section');
        const order = Array.from(sections).map(s => s.id);
        localStorage.setItem('tp7-layout-order', JSON.stringify(order));
    }

    function loadLayoutOrder() {
        const saved = localStorage.getItem('tp7-layout-order');
        if (!saved) return;

        try {
            const order = JSON.parse(saved);
            const app = document.getElementById('app');

            order.forEach(id => {
                const section = document.getElementById(id);
                if (section) {
                    app.appendChild(section);
                }
            });
        } catch (e) {
            console.error('Failed to load layout order:', e);
        }
    }

    // Save control states to localStorage
    function saveControlState() {
        const controlState = {
            transport: state.transport,
            cues: Array.from(state.cues),
            cueCount: state.cueCount,
            pitchBend: parseInt(document.getElementById('pitch-bend').value),
            playmodeComp: document.getElementById('playmode-comp').checked,
            mixerVolumes: [],
            mixerMutes: [],
            inputGains: []
        };

        // Save mixer state
        document.querySelectorAll('.channel-strip').forEach((strip, i) => {
            const slider = strip.querySelector('.vol-slider');
            const muteBtn = strip.querySelector('.mute-btn');
            controlState.mixerVolumes[i] = parseInt(slider.value);
            controlState.mixerMutes[i] = muteBtn.classList.contains('active');
        });

        // Save input gain state
        document.querySelectorAll('.gain-slider').forEach((slider, i) => {
            controlState.inputGains[i] = parseInt(slider.value);
        });

        localStorage.setItem('tp7-control-state', JSON.stringify(controlState));
    }

    function loadControlState() {
        const saved = localStorage.getItem('tp7-control-state');
        if (!saved) return;

        try {
            const controlState = JSON.parse(saved);

            // Restore state object
            if (controlState.cueCount) {
                state.cueCount = controlState.cueCount;
                document.getElementById('cue-count').value = controlState.cueCount;
            }
            if (controlState.cues) {
                state.cues = new Set(controlState.cues);
            }
            // Recreate cue buttons with restored count and cues
            createCueButtons();

            // Restore pitch bend
            if (controlState.pitchBend !== undefined) {
                document.getElementById('pitch-bend').value = controlState.pitchBend;
                updatePitchDisplay(controlState.pitchBend);
            }

            // Restore transport
            if (controlState.transport !== undefined) {
                updateTransportState(controlState.transport);
            }

            // Never restore an unconfirmed loop or armed cue recording.
            const playback = !!controlState.playmodeComp;
            document.getElementById('playmode-comp').checked = playback;
            updatePlaybackModeUI(playback);
            updateTransportState(state.transport);
            document.getElementById('pitch-manual').value = document.getElementById('pitch-bend').value;
            document.getElementById('rocker-manual').value = state.transport;

            // Restore mixer (elements created by createChannelStrips before this runs)
            if (controlState.mixerVolumes) {
                document.querySelectorAll('.channel-strip').forEach((strip, i) => {
                    if (controlState.mixerVolumes[i] !== undefined) {
                        const slider = strip.querySelector('.vol-slider');
                        const valueDisplay = strip.querySelector('.ch-value');
                        slider.value = controlState.mixerVolumes[i];
                        const pct = Math.round((slider.value / MIDI.MAX) * 100);
                        valueDisplay.textContent = pct + '%';
                    }
                    if (controlState.mixerMutes && controlState.mixerMutes[i]) {
                        const muteBtn = strip.querySelector('.mute-btn');
                        muteBtn.classList.add('active');
                        muteBtn.textContent = 'Unmute';
                    }
                });
            }

            // Restore input gains (elements created by createGainControls before this runs)
            if (controlState.inputGains) {
                document.querySelectorAll('.gain-slider').forEach((slider, i) => {
                    if (controlState.inputGains[i] !== undefined) {
                        slider.value = controlState.inputGains[i];
                        const valueDisplay = slider.closest('.gain-control').querySelector('.gain-value');
                        const db = Math.round((slider.value / MIDI.MAX) * TP7.MAX_GAIN_DB);
                        valueDisplay.textContent = db + 'dB';
                    }
                });
            }

        } catch (e) {
            console.error('Failed to load control state:', e);
        }
    }

    // Auto-save on changes
    function setupAutoSave() {
        // Debounce save
        let saveTimeout;
        const debouncedSave = () => {
            clearTimeout(saveTimeout);
            saveTimeout = setTimeout(saveControlState, 500);
        };

        // Listen for changes
        document.querySelectorAll('.transport-btn, .rocker-preset, .pitch-preset, .scale-with-ticks button, .gain-buttons button, .manual-input button, #mixer-reset').forEach(btn =>
            btn.addEventListener('click', debouncedSave));
        document.getElementById('pitch-bend').addEventListener('input', debouncedSave);
        document.getElementById('speed-slider').addEventListener('input', debouncedSave);
        document.getElementById('channel-strips').addEventListener('input', debouncedSave);
        document.getElementById('channel-strips').addEventListener('click', debouncedSave);
        document.getElementById('gain-controls').addEventListener('input', debouncedSave);
        document.getElementById('loop-toggle').addEventListener('click', debouncedSave);
        document.getElementById('cue-grid').addEventListener('input', debouncedSave);
        document.getElementById('cue-count').addEventListener('change', debouncedSave);
        document.getElementById('playmode-comp').addEventListener('change', debouncedSave);
    }

    // Load saved layout and state on init
    loadLayoutOrder();
    loadControlState();
    setupAutoSave();

    // Native modal focus and Escape handling keep the shortcut list self-contained.
    const hotkeys = document.getElementById('hotkey-popup');
    document.getElementById('hotkey-btn').addEventListener('click', () => {
        releaseCues();
        hotkeys.showModal();
    });
    document.getElementById('hotkey-close').addEventListener('click', () => hotkeys.close());
    hotkeys.addEventListener('click', event => {
        if (event.target === hotkeys) hotkeys.close();
    });

    // Pointer users can resume transport shortcuts immediately after toggling a checkbox.
    document.querySelectorAll('#app input[type="checkbox"]').forEach(box => {
        box.addEventListener('click', event => {
            if (event.detail > 0) box.blur();
        });
    });

    // Keyboard bindings
    document.addEventListener('keydown', (e) => {
        // Ignore if typing in an input
        if (e.target.matches('input:not([type="range"]), textarea, select, [contenteditable]') || e.ctrlKey || e.altKey || e.metaKey) return;

        if (hotkeys.open || editMode) return;

        // Number keys map directly: 1->1, 2->2, ..., 9->9, 0->0
        // Backtick ` also maps to 0 (convenient for Mac)
        const pad = e.target.closest('.cue-btn');
        if (/^[0-9`]$/.test(e.key) || (pad && (e.key === ' ' || e.key === 'Enter'))) {
            const note = pad && (e.key === ' ' || e.key === 'Enter') ? Number(pad.dataset.note)
                : e.key === '`' ? 0 : Number(e.key);
            const button = document.querySelector(`.cue-btn[data-note="${note}"]`);
            if (button && !e.repeat) holdCue(e.code || e.key, note, button);
            e.preventDefault();
        }
        // Transport shortcuts
        else if (e.key === ' ') { // Space = Play/Stop toggle
            const playback = document.getElementById('playmode-comp').checked;
            const stop = playback ? TP7.SPEED_REW_1X : TP7.SPEED_STOP;
            const play = playback ? TP7.SPEED_STOP : TP7.SPEED_FWD_1X;
            if (!e.repeat) setTransport(state.transport === stop ? play : stop);
            e.preventDefault();
        }
        // Cue Rec toggle
        else if (e.key === 'c' || e.key === 'C') {
            if (!e.repeat) setCueRecMode(!state.cueRecMode);
            e.preventDefault();
        }
        // Loop controls
        else if (e.key === 'i' || e.key === 'I') { // Loop In
            handleLoopClick(1);
            e.preventDefault();
        } else if (e.key === 'o' || e.key === 'O') { // Loop Out
            handleLoopClick(2);
            e.preventDefault();
        } else if (e.key === 'p' || e.key === 'P') { // Loop Off
            handleLoopClick(0);
            e.preventDefault();
        }
    });

    document.addEventListener('keyup', event => releaseCue(event.code || event.key));
    window.addEventListener('blur', () => releaseCues());
    window.addEventListener('pagehide', () => releaseCues());
    document.addEventListener('visibilitychange', () => {
        if (document.hidden) releaseCues();
    });

    // =====================================================================
    // Dismissible Boxes
    // =====================================================================

    const DISMISSED_KEY = 'tp7-dismissed-boxes';

    function loadDismissedBoxes() {
        try {
            const dismissed = JSON.parse(localStorage.getItem(DISMISSED_KEY) || '[]');
            dismissed.forEach(id => {
                const box = document.getElementById(id);
                if (box) box.classList.add('dismissed');
            });
        } catch (e) {
            console.error('Failed to load dismissed boxes:', e);
        }
    }

    function saveDismissedBox(id) {
        try {
            const dismissed = JSON.parse(localStorage.getItem(DISMISSED_KEY) || '[]');
            if (!dismissed.includes(id)) {
                dismissed.push(id);
                localStorage.setItem(DISMISSED_KEY, JSON.stringify(dismissed));
            }
        } catch (e) {
            console.error('Failed to save dismissed box:', e);
        }
    }

    // Handle dismiss button clicks
    document.querySelectorAll('.dismiss-btn').forEach(btn => {
        btn.addEventListener('click', (e) => {
            const box = e.target.closest('.dismissible');
            if (box && box.id) {
                box.classList.add('dismissed');
                saveDismissedBox(box.id);
            }
        });
    });

    // Load dismissed state
    loadDismissedBoxes();
});
