// Motor DSP de reverberación de estudio (Web Audio API)
// - Respuesta al impulso estéreo sintética con reflexiones tempranas y cola difusa amortiguada
// - Doble convolver con crossfade sin clics al ajustar el decaimiento
// - Crossfade de potencia constante Dry/Wet, filtro high-pass/low-pass, pre-delay y limitador
(function (root) {
  'use strict';

  const config = root.REVERB_CONFIG;

  function clamp(val, min, max) {
    if (config && typeof config.clamp === 'function') {
      return config.clamp(val, min, max);
    }
    const n = Number(val);
    if (!Number.isFinite(n)) return min;
    return Math.min(max, Math.max(min, n));
  }

  function sanitizeParams(raw) {
    if (config && typeof config.sanitizeParams === 'function') {
      return config.sanitizeParams(raw);
    }
    return {
      preset: 'studio',
      mix: Math.round(clamp(raw?.mix ?? 28, 0, 100)),
      decay: Math.round(clamp(raw?.decay ?? 1.3, 0.3, 8.0) * 10) / 10,
      tone: Math.round(clamp(raw?.tone ?? 68, 0, 100)),
      preDelay: Math.round(clamp(raw?.preDelay ?? 15, 0, 120)),
      gain: Math.round(clamp(raw?.gain ?? 100, 50, 150)),
      bypass: Boolean(raw?.bypass)
    };
  }

  function mapToneToCutoffHz(tone) {
    const t = clamp(tone, 0, 100) / 100;
    // Mapeo logarítmico: 800 Hz (cálido/oscuro) a 16 000 Hz (brillante/abierto)
    return 800 * Math.pow(20, t);
  }

  function generateImpulseResponse(audioContext, decaySeconds) {
    const duration = clamp(decaySeconds, 0.3, 8.0);
    const sampleRate = audioContext.sampleRate;
    const length = Math.max(1, Math.floor(sampleRate * duration));
    const buffer = audioContext.createBuffer(2, length, sampleRate);

    const left = buffer.getChannelData(0);
    const right = buffer.getChannelData(1);

    // 8 reflexiones tempranas asimétricas entre 5ms y 45ms para amplitud estéreo natural
    const earlyReflections = [
      { ms: 5.3,  gainL: 0.72, gainR: 0.24 },
      { ms: 9.1,  gainL: 0.26, gainR: 0.68 },
      { ms: 13.7, gainL: 0.58, gainR: 0.32 },
      { ms: 19.4, gainL: 0.20, gainR: 0.55 },
      { ms: 24.8, gainL: 0.46, gainR: 0.25 },
      { ms: 31.2, gainL: 0.18, gainR: 0.42 },
      { ms: 37.6, gainL: 0.34, gainR: 0.22 },
      { ms: 44.1, gainL: 0.16, gainR: 0.29 }
    ];

    for (let i = 0; i < earlyReflections.length; i++) {
      const ref = earlyReflections[i];
      const idx = Math.floor((ref.ms / 1000) * sampleRate);
      if (idx >= 0 && idx < length) {
        const sign = i % 2 === 0 ? 1 : -1;
        left[idx] += sign * ref.gainL * 0.55;
        right[idx] += -sign * ref.gainR * 0.55;
      }
    }

    // Cola difusa estéreo decorrelacionada con amortiguación progresiva de agudos
    let lpL = 0;
    let lpR = 0;
    let sumSq = 0;

    // Coeficientes para suavizado exponencial progresivo (absorción de aire)
    const bloomTime = 0.012; // 12ms
    const rt60Constant = 6.907755; // ln(1000) => caída de 60 dB al final de duration

    for (let i = 0; i < length; i++) {
      const t = i / sampleRate;
      const progress = t / duration;
      const bloom = t < bloomTime ? t / bloomTime : 1.0;
      const decay = Math.exp(-rt60Constant * progress);
      const env = bloom * decay;

      // Ruido independiente por canal para true stereo decorrelation
      const noiseL = Math.random() * 2 - 1;
      const noiseR = Math.random() * 2 - 1;

      // Filtro low-pass 1-polo cuya frecuencia baja conforme avanza la cola
      const alpha = 0.72 * Math.exp(-progress * 1.9) + 0.08;
      lpL += alpha * (noiseL - lpL);
      lpR += alpha * (noiseR - lpR);

      const sampleL = left[i] + lpL * env * 0.48;
      const sampleR = right[i] + lpR * env * 0.48;

      left[i] = sampleL;
      right[i] = sampleR;
      sumSq += sampleL * sampleL + sampleR * sampleR;
    }

    // Normalización energética real (norma L2 por canal):
    // mantiene volumen percibido consistente (~0 dB en banda musical) sin saturar entre 0.3s y 8.0s
    const channelL2 = Math.sqrt(sumSq / 2);
    const targetEnergy = 0.78;
    const normScale = channelL2 > 1e-6 ? targetEnergy / channelL2 : 1.0;

    for (let i = 0; i < length; i++) {
      left[i] *= normScale;
      right[i] *= normScale;
    }

    return buffer;
  }

  class TabReverbSession {
    constructor(audioContext, stream, initialParams) {
      this.ctx = audioContext;
      this.stream = stream;
      this.params = sanitizeParams(initialParams);
      this.currentDecay = this.params.decay;
      this.activeConvIdx = 0;
      this.decayTimer = null;
      this.destroyed = false;

      // Entrada de audio del stream de la pestaña
      this.source = this.ctx.createMediaStreamSource(stream);

      // Ruta seca (Dry)
      this.dryGain = this.ctx.createGain();

      // Ruta húmeda (Wet): pre-delay -> high-pass -> doble convolver -> low-pass -> wetGain
      this.preDelayNode = this.ctx.createDelay(0.25);
      this.wetHighpass = this.ctx.createBiquadFilter();
      this.wetHighpass.type = 'highpass';
      this.wetHighpass.frequency.value = 120;
      this.wetHighpass.Q.value = 0.7;

      const initialBuffer = generateImpulseResponse(this.ctx, this.params.decay);

      this.convolverA = this.ctx.createConvolver();
      this.convolverA.normalize = false;
      this.convolverA.buffer = initialBuffer;

      this.convolverB = this.ctx.createConvolver();
      this.convolverB.normalize = false;
      this.convolverB.buffer = initialBuffer;

      this.convGainA = this.ctx.createGain();
      this.convGainB = this.ctx.createGain();
      this.convGainA.gain.value = 1.0;
      this.convGainB.gain.value = 0.0;

      this.wetLowpass = this.ctx.createBiquadFilter();
      this.wetLowpass.type = 'lowpass';
      this.wetLowpass.frequency.value = mapToneToCutoffHz(this.params.tone);
      this.wetLowpass.Q.value = 0.7;

      this.wetGain = this.ctx.createGain();

      // Bus de suma -> ganancia maestra -> limitador de seguridad -> analizador -> salida
      this.sumBus = this.ctx.createGain();
      this.sumBus.gain.value = 1.0;

      this.limiter = this.ctx.createDynamicsCompressor();
      this.limiter.threshold.value = -1.5;
      this.limiter.knee.value = 6;
      this.limiter.ratio.value = 12;
      this.limiter.attack.value = 0.002;
      this.limiter.release.value = 0.12;

      this.masterGain = this.ctx.createGain();

      this.analyser = this.ctx.createAnalyser();
      this.analyser.fftSize = 256;
      this.analyser.smoothingTimeConstant = 0.78;
      this.freqBuffer = new Uint8Array(this.analyser.frequencyBinCount);

      // Conexión del grafo
      this.source.connect(this.dryGain);
      this.dryGain.connect(this.sumBus);

      this.source.connect(this.preDelayNode);
      this.preDelayNode.connect(this.wetHighpass);

      this.wetHighpass.connect(this.convolverA);
      this.wetHighpass.connect(this.convolverB);

      this.convolverA.connect(this.convGainA);
      this.convolverB.connect(this.convGainB);

      this.convGainA.connect(this.wetLowpass);
      this.convGainB.connect(this.wetLowpass);

      this.wetLowpass.connect(this.wetGain);
      this.wetGain.connect(this.sumBus);

      this.sumBus.connect(this.masterGain);
      this.masterGain.connect(this.limiter);
      this.limiter.connect(this.analyser);
      this.analyser.connect(this.ctx.destination);

      // Aplicar parámetros iniciales de forma inmediata
      this.applyParams(this.params, true);
    }

    _setAudioParam(audioParam, targetValue, immediate) {
      const now = this.ctx.currentTime;
      if (immediate) {
        if (typeof audioParam.cancelScheduledValues === 'function') {
          audioParam.cancelScheduledValues(now);
        }
        audioParam.setValueAtTime(targetValue, now);
      } else {
        audioParam.setTargetAtTime(targetValue, now, 0.015);
      }
    }

    applyParams(nextParams, immediate = false) {
      if (this.destroyed) return this.params;

      const clean = sanitizeParams(nextParams);
      const decayChanged = Math.abs(clean.decay - this.currentDecay) > 0.05;
      this.params = clean;

      let dryLevel;
      let wetLevel;
      let outLevel;

      if (clean.bypass) {
        dryLevel = 1.0;
        wetLevel = 0.0;
        outLevel = 1.0;
      } else {
        const w = clean.mix / 100;
        // Equal-power crossfade puro sin realce adicional en la cola húmeda
        dryLevel = Math.cos(w * Math.PI * 0.5);
        wetLevel = Math.sin(w * Math.PI * 0.5);
        outLevel = clean.gain / 100;
      }

      const cutoffHz = mapToneToCutoffHz(clean.tone);
      const preDelaySec = clean.preDelay / 1000;

      this._setAudioParam(this.dryGain.gain, dryLevel, immediate);
      this._setAudioParam(this.wetGain.gain, wetLevel, immediate);
      this._setAudioParam(this.masterGain.gain, outLevel, immediate);
      this._setAudioParam(this.wetLowpass.frequency, cutoffHz, immediate);
      this._setAudioParam(this.preDelayNode.delayTime, preDelaySec, immediate);

      if (decayChanged) {
        this._scheduleDecayCrossfade(clean.decay);
      }

      return this.params;
    }

    _scheduleDecayCrossfade(targetDecay) {
      if (this.decayTimer) {
        clearTimeout(this.decayTimer);
        this.decayTimer = null;
      }

      this.decayTimer = setTimeout(() => {
        this.decayTimer = null;
        if (this.destroyed) return;
        this._performDecayCrossfade(targetDecay);
      }, 75);
    }

    _performDecayCrossfade(targetDecay) {
      if (this.destroyed) return;

      const newBuffer = generateImpulseResponse(this.ctx, targetDecay);
      const nextIdx = 1 - this.activeConvIdx;
      const incomingConv = nextIdx === 0 ? this.convolverA : this.convolverB;
      const incomingGain = nextIdx === 0 ? this.convGainA : this.convGainB;
      const outgoingGain = nextIdx === 0 ? this.convGainB : this.convGainA;

      incomingConv.buffer = newBuffer;

      const now = this.ctx.currentTime;
      const fadeDuration = 0.06;

      outgoingGain.gain.cancelScheduledValues(now);
      outgoingGain.gain.setValueAtTime(outgoingGain.gain.value, now);
      outgoingGain.gain.linearRampToValueAtTime(0.0, now + fadeDuration);

      incomingGain.gain.cancelScheduledValues(now);
      incomingGain.gain.setValueAtTime(incomingGain.gain.value, now);
      incomingGain.gain.linearRampToValueAtTime(1.0, now + fadeDuration);

      this.activeConvIdx = nextIdx;
      this.currentDecay = targetDecay;
    }

    getVisualizerData() {
      const barCount = 24;
      if (this.destroyed) {
        return { bars: new Array(barCount).fill(0), level: 0 };
      }

      this.analyser.getByteFrequencyData(this.freqBuffer);
      const bins = this.freqBuffer.length; // 128
      const usableBins = Math.min(bins, 96); // priorizar rango audible musical
      const bars = new Array(barCount);
      let total = 0;

      for (let i = 0; i < barCount; i++) {
        // Distribución ligeramente logarítmica para que bajos/medios/agudos se vean equilibrados
        const startRatio = Math.pow(i / barCount, 1.35);
        const endRatio = Math.pow((i + 1) / barCount, 1.35);
        let startIdx = Math.floor(startRatio * usableBins);
        let endIdx = Math.max(startIdx + 1, Math.floor(endRatio * usableBins));
        if (endIdx > bins) endIdx = bins;
        if (startIdx >= bins) startIdx = bins - 1;

        let sum = 0;
        let count = 0;
        for (let b = startIdx; b < endIdx; b++) {
          sum += this.freqBuffer[b];
          count++;
        }
        const avg = count > 0 ? sum / (count * 255) : 0;
        const shaped = Math.min(1, Math.pow(avg, 0.82) * 1.18);
        bars[i] = shaped;
        total += avg;
      }

      return {
        bars,
        level: Math.min(1, total / barCount)
      };
    }

    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;

      if (this.decayTimer) {
        clearTimeout(this.decayTimer);
        this.decayTimer = null;
      }

      const nodes = [
        this.source,
        this.dryGain,
        this.preDelayNode,
        this.wetHighpass,
        this.convolverA,
        this.convolverB,
        this.convGainA,
        this.convGainB,
        this.wetLowpass,
        this.wetGain,
        this.sumBus,
        this.limiter,
        this.masterGain,
        this.analyser
      ];

      for (const node of nodes) {
        if (!node) continue;
        try {
          node.disconnect();
        } catch (_) {}
      }

      if (this.stream && typeof this.stream.getTracks === 'function') {
        for (const track of this.stream.getTracks()) {
          try {
            track.stop();
          } catch (_) {}
        }
      }
    }
  }

  root.ReverbEngine = {
    generateImpulseResponse,
    mapToneToCutoffHz,
    TabReverbSession
  };
})(typeof globalThis !== 'undefined' ? globalThis : self);
