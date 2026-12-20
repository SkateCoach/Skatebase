// TrickLab iPhone app. One loop: pick a trick, record or upload one try,
// get one fix, one drill and a replay of the moment. Talks to the TrickLab
// server (same repo, root folder) through API_BASE_URL in app.json.

import { StatusBar } from 'expo-status-bar';
import { useEffect, useRef, useState } from 'react';
import { View, Text, Pressable, ScrollView, StyleSheet, Linking, ActivityIndicator, Alert, TextInput } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { CameraView, useCameraPermissions } from 'expo-camera';
import * as ImagePicker from 'expo-image-picker';
import { useVideoPlayer, VideoView } from 'expo-video';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Crypto from 'expo-crypto';
import Constants from 'expo-constants';

const API = String(Constants.expoConfig?.extra?.apiBaseUrl || '').replace(/\/+$/, '');
const VERSION = Constants.expoConfig?.version || '1.0.0';
const MAX_RECORD_S = 10;
const MAX_UPLOAD_S = 20;
const PREFS_KEY = 'tricklab.prefs.v1';
const SESSION_MS = 6 * 3600 * 1000; // a last fix only counts within one practice session

const C = {
  canvas: '#131416', surface: '#232529', line: '#33363c', accent: '#E5FF49', onAccent: '#131416',
  text: '#F4F4F5', text2: '#A1A1AA', success: '#72D39A', caution: '#F9B44B', error: '#F87171',
};

const OUTCOME = {
  landed_clean: ['Landed clean', C.success], landed_sketchy: ['Landed, a bit sketchy', C.caution],
  primo: ['Primo landing', C.error], under_rotated: ['Under-rotated', C.error], over_rotated: ['Over-rotated', C.error],
  no_flip: ['No flip', C.error], bailed: ['Bailed', C.error], stepped_off: ['Stepped off', C.error], unclear: ['Outcome unclear', C.line],
};
const PHASE = { setup: 'Setup', crouch: 'Crouch', pop: 'Pop', slide: 'Slide', drag: 'Drag', flick: 'Flick', level: 'Level', air: 'Air', catch: 'Catch', landing: 'Landing', ride_away: 'Ride away' };
const FOLLOWUP = {
  yes: ['You did it', C.success], partly: ['Getting there', C.caution], no: ['Not yet', C.error], not_visible: ["Couldn't see it this time", C.line],
};
const VERDICT_COLOR = { good: C.success, needs_work: C.caution, not_visible: C.line };

const cap = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : '');
const fmtT = (t) => `${Number(t).toFixed(1)} s`;

// ---------- shared pieces ----------
function Btn({ title, onPress, kind = 'primary', disabled }) {
  const primary = kind === 'primary';
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      disabled={disabled}
      style={({ pressed }) => [s.btn, primary ? s.btnPrimary : s.btnSecondary, (pressed || disabled) && { opacity: 0.6 }]}
    >
      <Text style={[s.btnText, { color: primary ? C.onAccent : C.text }]}>{title}</Text>
    </Pressable>
  );
}

function Segmented({ options, value, onChange }) {
  return (
    <View style={s.seg}>
      {options.map(([v, label]) => (
        <Pressable key={v} onPress={() => onChange(v)} style={[s.segItem, value === v && s.segItemOn]} accessibilityState={{ selected: value === v }}>
          <Text style={[s.segText, value === v && { color: C.onAccent }]}>{label}</Text>
        </Pressable>
      ))}
    </View>
  );
}

function Card({ children, style }) {
  return <View style={[s.card, style]}>{children}</View>;
}

// ---------- app ----------
export default function App() {
  return (
    <SafeAreaProvider>
      <StatusBar style="light" />
      <Main />
    </SafeAreaProvider>
  );
}

function Main() {
  const [screen, setScreen] = useState('loading');
  const [prefs, setPrefs] = useState({ trick: 'ollie', stance: 'regular', consent: null, lastFix: {} });
  const [clip, setClip] = useState(null); // { uri, duration, source, key }
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [progress, setProgress] = useState(0);
  const [stage, setStage] = useState('upload');
  const afterConsent = useRef(null);

  useEffect(() => {
    AsyncStorage.getItem(PREFS_KEY)
      .then((raw) => {
        const saved = raw ? JSON.parse(raw) : {};
        const next = { trick: 'ollie', stance: 'regular', consent: null, lastFix: {}, ...saved };
        setPrefs(next);
        setScreen(next.consent === null ? 'consent' : 'home');
      })
      .catch(() => setScreen('consent'));
  }, []);

  const savePrefs = (patch) => {
    setPrefs((p) => {
      const next = { ...p, ...patch };
      AsyncStorage.setItem(PREFS_KEY, JSON.stringify(next)).catch(() => {});
      return next;
    });
  };

  const lastFixFor = (trick) => {
    const f = prefs.lastFix?.[trick];
    return f && Date.now() - f.at < SESSION_MS ? f : null;
  };

  const useClip = (c) => {
    setClip({ ...c, key: Crypto.randomUUID() });
    setScreen('preview');
  };

  const pickFromLibrary = async () => {
    const res = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['videos'], allowsEditing: true, videoMaxDuration: MAX_UPLOAD_S, quality: 1,
    });
    if (res.canceled || !res.assets?.length) return;
    const a = res.assets[0];
    const seconds = a.duration ? a.duration / 1000 : null;
    if (seconds && seconds > MAX_UPLOAD_S + 0.5) {
      Alert.alert('Clip too long', `That clip is ${Math.round(seconds)} s. Trim it to one try, ${MAX_UPLOAD_S} s or less.`);
      return;
    }
    useClip({ uri: a.uri, duration: seconds, source: 'upload', name: a.fileName, type: a.mimeType });
  };

  const analyze = () => {
    if (prefs.consent !== true) {
      afterConsent.current = 'analyze';
      setScreen('consent');
      return;
    }
    runAnalysis();
  };

  const runAnalysis = () => {
    if (!API) {
      setError('The app is missing its server address. Please update TrickLab.');
      setScreen('error');
      return;
    }
    setError(null);
    setProgress(0);
    setStage('upload');
    setScreen('analyzing');

    const ext = (clip.name && clip.name.split('.').pop()) || (clip.uri.split('.').pop() || 'mov');
    const form = new FormData();
    form.append('trick', prefs.trick);
    form.append('stance', prefs.stance);
    form.append('source', 'ios');
    form.append('idempotency_key', clip.key);
    const last = lastFixFor(prefs.trick);
    if (last) {
      form.append('previous_mistake_id', last.mistake_id);
      form.append('previous_cue', last.cue || '');
    }
    form.append('video', { uri: clip.uri, name: `clip.${ext.toLowerCase()}`, type: clip.type || (ext.toLowerCase() === 'mp4' ? 'video/mp4' : 'video/quicktime') });

    const xhr = new XMLHttpRequest();
    xhr.open('POST', `${API}/api/analyze`);
    xhr.timeout = 180000;
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) setProgress(e.loaded / e.total);
      if (e.lengthComputable && e.loaded >= e.total) setStage('review');
    };
    xhr.upload.onload = () => setStage('review');
    xhr.onload = () => {
      let body = {};
      try { body = JSON.parse(xhr.responseText); } catch {}
      if (xhr.status >= 200 && xhr.status < 300 && body.result) {
        const r = body.result;
        const usable = r.video_quality?.usable !== false && (!r.trick_detected || r.trick_detected === r.trick_selected);
        if (usable) {
          // remember this fix for the next try; a clean landing with no fix clears it
          const lastFix = { ...(prefs.lastFix || {}) };
          if (r.primary_mistake) lastFix[r.trick_selected] = { mistake_id: r.primary_mistake.id, cue: r.cue || '', at: Date.now() };
          else delete lastFix[r.trick_selected];
          savePrefs({ lastFix });
        }
        setData(body);
        setScreen('result');
      } else {
        setError(body.error || 'The analysis failed. Your clip was not counted. Please try again.');
        setScreen('error');
      }
    };
    xhr.onerror = () => { setError('Upload failed. Check your connection and try again.'); setScreen('error'); };
    xhr.ontimeout = () => { setError('This is taking too long. Your clip was not counted. Try again.'); setScreen('error'); };
    xhr.send(form);
  };

  if (screen === 'loading') {
    return <SafeAreaView style={s.screen}><ActivityIndicator color={C.accent} style={{ marginTop: 80 }} /></SafeAreaView>;
  }
  if (screen === 'consent') {
    return (
      <ConsentScreen
        onAgree={() => {
          savePrefs({ consent: true });
          if (afterConsent.current === 'analyze') { afterConsent.current = null; setScreen('preview'); setTimeout(runAnalysis, 0); }
          else setScreen('home');
        }}
        onDecline={() => {
          savePrefs({ consent: false });
          setScreen(afterConsent.current === 'analyze' ? 'preview' : 'home');
          afterConsent.current = null;
        }}
      />
    );
  }
  if (screen === 'record') {
    return <RecordScreen focus={lastFixFor(prefs.trick)?.cue} onCancel={() => setScreen('home')} onDone={(c) => useClip(c)} onUpload={() => { setScreen('home'); pickFromLibrary(); }} />;
  }
  if (screen === 'preview' && clip) {
    return <PreviewScreen clip={clip} prefs={prefs} onAnalyze={analyze} onRetake={() => setScreen('home')} />;
  }
  if (screen === 'analyzing') {
    return (
      <SafeAreaView style={[s.screen, { justifyContent: 'center', alignItems: 'center' }]}>
        <ActivityIndicator size="large" color={C.accent} />
        <Text style={[s.h1, { textAlign: 'center', marginTop: 24 }]}>{stage === 'upload' ? `Uploading ${Math.round(progress * 100)}%` : 'Reviewing your try'}</Text>
        <Text style={[s.muted, { textAlign: 'center' }]}>{stage === 'upload' ? 'Sending your clip' : 'Finding the moment and picking your one fix'}</Text>
      </SafeAreaView>
    );
  }
  if (screen === 'error') {
    return (
      <SafeAreaView style={s.screen}>
        <ScrollView contentContainerStyle={s.pad}>
          <Text style={s.h1}>That didn't work</Text>
          <Text style={[s.body, { marginTop: 8 }]}>{error}</Text>
          {clip && <Btn title="Retry" onPress={runAnalysis} />}
          <Btn title="Film a new clip" kind="secondary" onPress={() => setScreen('record')} />
          <Btn title="Back to start" kind="secondary" onPress={() => setScreen('home')} />
        </ScrollView>
      </SafeAreaView>
    );
  }
  if (screen === 'result' && data && clip) {
    return <ResultScreen data={data} clip={clip} onAgain={() => setScreen('record')} onChange={() => setScreen('home')} />;
  }
  if (screen === 'settings') {
    return <SettingsScreen prefs={prefs} savePrefs={savePrefs} onBack={() => setScreen('home')} />;
  }
  return (
    <HomeScreen
      prefs={prefs}
      savePrefs={savePrefs}
      onRecord={() => setScreen('record')}
      onUpload={pickFromLibrary}
      onSettings={() => setScreen('settings')}
    />
  );
}

// ---------- screens ----------
function ConsentScreen({ onAgree, onDecline }) {
  return (
    <SafeAreaView style={s.screen}>
      <ScrollView contentContainerStyle={s.pad}>
        <Text style={s.brand}>TrickLab</Text>
        <Text style={[s.h1, { marginTop: 24 }]}>Before your first review</Text>
        <Card>
          <Text style={s.body}>TrickLab sends the clip you choose to our server. We pull about 24 still frames from it and send them, with your trick and stance, to Claude, an AI made by Anthropic, to coach you.</Text>
          <Text style={[s.body, { marginTop: 10 }]}>The video and frames are deleted right after. No account, no ads, no tracking. You can change this anytime in Settings.</Text>
          <Pressable onPress={() => Linking.openURL(`${API}/privacy`)}><Text style={s.link}>Read the privacy policy</Text></Pressable>
        </Card>
        <Btn title="I agree" onPress={onAgree} />
        <Btn title="Not now" kind="secondary" onPress={onDecline} />
      </ScrollView>
    </SafeAreaView>
  );
}

function HomeScreen({ prefs, savePrefs, onRecord, onUpload, onSettings }) {
  return (
    <SafeAreaView style={s.screen}>
      <ScrollView contentContainerStyle={s.pad}>
        <View style={s.rowBetween}>
          <Text style={s.brand}>TrickLab</Text>
          <Pressable onPress={onSettings} hitSlop={12} accessibilityLabel="Settings"><Text style={s.settingsIcon}>Settings</Text></Pressable>
        </View>
        <Text style={[s.h1, { marginTop: 18 }]}>Film one try.{'\n'}Get one fix.</Text>

        <Text style={s.label}>Trick</Text>
        <Segmented options={[['ollie', 'Ollie'], ['kickflip', 'Kickflip']]} value={prefs.trick} onChange={(v) => savePrefs({ trick: v })} />
        <Text style={s.label}>Stance</Text>
        <Segmented options={[['regular', 'Regular'], ['goofy', 'Goofy']]} value={prefs.stance} onChange={(v) => savePrefs({ stance: v })} />
        <Text style={[s.muted, { marginTop: 6 }]}>Regular is left foot forward. Goofy is right foot forward.</Text>

        <Btn title="Record" onPress={onRecord} />
        <Btn title="Upload from library" kind="secondary" onPress={onUpload} />

        <Card style={{ marginTop: 20 }}>
          <Text style={s.cardTitle}>For a clip we can read</Text>
          <Text style={s.body}>• Film from the side, low, about knee height</Text>
          <Text style={s.body}>• Whole body and whole board in frame</Text>
          <Text style={s.body}>• One try per clip</Text>
        </Card>
      </ScrollView>
    </SafeAreaView>
  );
}

function RecordScreen({ focus, onCancel, onDone, onUpload }) {
  const [perm, requestPerm] = useCameraPermissions();
  const cam = useRef(null);
  const [ready, setReady] = useState(false);
  const [timer, setTimer] = useState(false);
  const [count, setCount] = useState(0);
  const [recording, setRecording] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const tick = useRef(null);

  useEffect(() => () => clearInterval(tick.current), []);

  if (!perm) return <SafeAreaView style={s.screen} />;
  if (!perm.granted) {
    return (
      <SafeAreaView style={s.screen}>
        <ScrollView contentContainerStyle={s.pad}>
          <Text style={s.h1}>Camera access needed</Text>
          <Text style={[s.body, { marginTop: 8 }]}>TrickLab uses the camera only to record your try.</Text>
          {perm.canAskAgain
            ? <Btn title="Allow camera" onPress={requestPerm} />
            : <Btn title="Open Settings" onPress={() => Linking.openSettings()} />}
          <Btn title="Upload from library instead" kind="secondary" onPress={onUpload} />
          <Btn title="Cancel" kind="secondary" onPress={onCancel} />
        </ScrollView>
      </SafeAreaView>
    );
  }

  const start = async () => {
    if (!ready || recording || count) return;
    if (timer) {
      for (let n = 5; n > 0; n--) { setCount(n); await new Promise((r) => setTimeout(r, 1000)); }
      setCount(0);
    }
    setRecording(true);
    const t0 = Date.now();
    tick.current = setInterval(() => setElapsed((Date.now() - t0) / 1000), 100);
    try {
      const res = await cam.current.recordAsync({ maxDuration: MAX_RECORD_S });
      clearInterval(tick.current);
      setRecording(false);
      if (res?.uri) onDone({ uri: res.uri, duration: (Date.now() - t0) / 1000, source: 'record', type: 'video/quicktime', name: 'clip.mov' });
    } catch {
      clearInterval(tick.current);
      setRecording(false);
      Alert.alert('Recording stopped', 'Something interrupted the recording. Try again.');
    }
  };
  const stop = () => cam.current?.stopRecording();

  return (
    <View style={{ flex: 1, backgroundColor: '#000' }}>
      <CameraView ref={cam} style={{ flex: 1 }} facing="back" mode="video" mute onCameraReady={() => setReady(true)} />
      <SafeAreaView style={StyleSheet.absoluteFill} pointerEvents="box-none">
        <View style={[s.rowBetween, { padding: 16 }]}>
          <Pressable onPress={() => { if (recording) stop(); onCancel(); }} style={s.chip}><Text style={s.chipText}>Cancel</Text></Pressable>
          <Pressable onPress={() => !recording && setTimer(!timer)} style={[s.chip, timer && s.chipOn]}>
            <Text style={[s.chipText, timer && { color: C.onAccent }]}>5 s timer {timer ? 'on' : 'off'}</Text>
          </Pressable>
        </View>
        {!!focus && <View style={s.focus} pointerEvents="none"><Text style={s.focusText}>Focus: {focus}</Text></View>}
        <View style={s.frameGuide} pointerEvents="none"><Text style={s.guideText}>Whole body and board inside the box</Text></View>
        {count > 0 && <Text style={s.bigCount}>{count}</Text>}
        <View style={s.recBar}>
          {recording && (
            <View style={s.progressTrack}><View style={[s.progressFill, { width: `${Math.min(100, (elapsed / MAX_RECORD_S) * 100)}%` }]} /></View>
          )}
          <Text style={s.recTime}>{recording ? `${Math.max(0, MAX_RECORD_S - elapsed).toFixed(1)} s left` : ready ? 'Up to 10 s' : 'Starting camera'}</Text>
          <Pressable onPress={recording ? stop : start} style={s.recBtn} accessibilityLabel={recording ? 'Stop recording' : 'Start recording'}>
            <View style={recording ? s.recStop : s.recDot} />
          </Pressable>
        </View>
      </SafeAreaView>
    </View>
  );
}

function PreviewScreen({ clip, prefs, onAnalyze, onRetake }) {
  const player = useVideoPlayer(clip.uri, (p) => { p.loop = true; p.muted = true; p.play(); });
  return (
    <SafeAreaView style={s.screen}>
      <ScrollView contentContainerStyle={s.pad}>
        <Text style={s.h1}>Use this clip?</Text>
        <Text style={s.muted}>{clip.duration ? `${clip.duration.toFixed(1)} s · ` : ''}{cap(prefs.trick)} · {cap(prefs.stance)}</Text>
        <VideoView player={player} style={s.video} contentFit="contain" nativeControls={false} />
        <Btn title="Analyze" onPress={() => { player.pause(); onAnalyze(); }} />
        <Btn title="Retake" kind="secondary" onPress={() => { player.pause(); onRetake(); }} />
      </ScrollView>
    </SafeAreaView>
  );
}

function ResultScreen({ data, clip, onAgain, onChange }) {
  const r = data.result || {};
  const usable = r.video_quality?.usable !== false;
  const trickOk = !r.trick_detected || r.trick_detected === r.trick_selected;
  const mistakeT = r.primary_mistake?.timestamp_s;
  const [rate, setRate] = useState(1);
  const [looping, setLooping] = useState(false);
  const [showEvidence, setShowEvidence] = useState(false);
  const loopRef = useRef(null);

  const player = useVideoPlayer(clip.uri, (p) => { p.muted = true; p.timeUpdateEventInterval = 0.05; });

  useEffect(() => {
    const sub = player.addListener('timeUpdate', ({ currentTime }) => {
      const l = loopRef.current;
      if (l && currentTime >= l.end) player.currentTime = l.start;
    });
    return () => sub.remove();
  }, [player]);

  const setSpeed = (x) => { setRate(x); player.playbackRate = x; };
  const seek = (t) => { loopRef.current = null; setLooping(false); player.pause(); player.currentTime = Math.max(0, Number(t) || 0); };
  const watchMoment = () => {
    if (mistakeT == null) return;
    const start = Math.max(0, mistakeT - 0.8);
    loopRef.current = { start, end: mistakeT + 0.8 };
    setLooping(true);
    setSpeed(0.25);
    player.currentTime = start;
    player.play();
  };
  const stopLoop = () => { loopRef.current = null; setLooping(false); player.pause(); };

  const [oText, oColor] = OUTCOME[r.outcome] || OUTCOME.unclear;
  const phases = Array.isArray(r.phases) ? r.phases : [];

  return (
    <SafeAreaView style={s.screen} edges={['top', 'left', 'right']}>
      <ScrollView contentContainerStyle={[s.pad, { paddingBottom: 48 }]}>
        <Text style={s.h1}>{cap(r.trick_selected)}</Text>
        <View style={[s.pill, { backgroundColor: oColor }]}><Text style={s.pillText}>{usable ? oText : 'Could not judge this clip'}</Text></View>

        <VideoView player={player} style={s.video} contentFit="contain" nativeControls />
        {usable && trickOk && mistakeT != null && (
          <Btn title={looping ? 'Stop the loop' : `Watch the moment at ${fmtT(mistakeT)}`} onPress={looping ? stopLoop : watchMoment} />
        )}
        <View style={[s.seg, { marginTop: 10 }]}>
          {[1, 0.5, 0.25].map((x) => (
            <Pressable key={x} onPress={() => setSpeed(x)} style={[s.segItem, rate === x && s.segItemOn]}>
              <Text style={[s.segText, rate === x && { color: C.onAccent }]}>{x}x</Text>
            </Pressable>
          ))}
        </View>

        {!usable || !trickOk ? (
          <Card style={s.fixCard}>
            <Text style={s.fixLabel}>Film it again</Text>
            <Text style={s.cue}>{!trickOk ? `This looks like a ${r.trick_detected}, not a ${r.trick_selected}.` : 'We could not see enough to coach this try.'}</Text>
            {!!r.refilm_advice && <Text style={s.body}>{r.refilm_advice}</Text>}
            {!!r.limitations && <Text style={[s.muted, { marginTop: 6 }]}>{r.limitations}</Text>}
            <Text style={[s.muted, { marginTop: 6 }]}>This clip does not count against your free analyses.</Text>
          </Card>
        ) : (
          <>
            {r.followup && (
              <Card style={{ borderLeftWidth: 4, borderLeftColor: (FOLLOWUP[r.followup.applied] || FOLLOWUP.not_visible)[1] }}>
                <Text style={s.muted}>Last fix</Text>
                {!!r.followup.previous_cue && <Text style={[s.body, { marginTop: 4 }]}>{r.followup.previous_cue}</Text>}
                <Text style={[s.cardTitle, { marginTop: 6, marginBottom: 2 }]}>{(FOLLOWUP[r.followup.applied] || FOLLOWUP.not_visible)[0]}</Text>
                {!!r.followup.note && <Text style={s.muted}>{r.followup.note}</Text>}
              </Card>
            )}
            <Card style={s.fixCard}>
              <Text style={s.fixLabel}>{r.primary_mistake ? 'Your one fix' : 'Keep doing this'}</Text>
              {!!r.cue && <Text style={s.cue}>{r.cue}</Text>}
              {r.primary_mistake && (
                <Text style={s.muted}>{r.primary_mistake.name || r.primary_mistake.id}{mistakeT != null ? ` at ${fmtT(mistakeT)}` : ''}</Text>
              )}
              {!!r.primary_mistake?.evidence && (
                <Pressable onPress={() => setShowEvidence(!showEvidence)}>
                  <Text style={s.link}>{showEvidence ? 'Hide what we saw' : 'What we saw'}</Text>
                </Pressable>
              )}
              {showEvidence && <Text style={[s.body, { marginTop: 6 }]}>{r.primary_mistake.evidence}</Text>}
            </Card>
            {!!r.drill && (
              <Card>
                <Text style={s.cardTitle}>Drill before your next try</Text>
                <Text style={s.body}>{r.drill}</Text>
                <Text style={[s.muted, { marginTop: 6 }]}>Wear a helmet and practice on smooth, flat ground.</Text>
              </Card>
            )}
          </>
        )}

        {phases.length > 0 && (
          <>
            <Text style={s.label}>Phase by phase</Text>
            <View style={s.chips}>
              {phases.map((p, i) => (
                <Pressable
                  key={`${p.phase}-${i}`}
                  onPress={() => p.verdict !== 'not_visible' && p.timestamp_s != null && seek(p.timestamp_s)}
                  style={[s.phaseChip, { borderColor: VERDICT_COLOR[p.verdict] || C.line }]}
                >
                  <View style={[s.dot, { backgroundColor: p.verdict === 'not_visible' ? 'transparent' : VERDICT_COLOR[p.verdict], borderColor: VERDICT_COLOR[p.verdict] || C.line }]} />
                  <Text style={s.phaseText}>{PHASE[p.phase] || cap(p.phase)}</Text>
                </Pressable>
              ))}
            </View>
            <Card>
              {phases.map((p, i) => (
                <View key={`n-${i}`} style={[s.phaseRow, i > 0 && { borderTopWidth: 1, borderTopColor: C.line }]}>
                  <Text style={s.phaseName}>{PHASE[p.phase] || cap(p.phase)}</Text>
                  <Text style={s.muted}>{p.verdict === 'not_visible' ? 'Not visible' : p.note}</Text>
                </View>
              ))}
            </Card>
          </>
        )}

        <Card>
          <Text style={s.body}>How sure we are: <Text style={{ color: { high: C.success, medium: C.caution, low: C.error }[r.confidence] || C.error, fontWeight: '700' }}>{cap(r.confidence || 'low')}</Text></Text>
          {usable && trickOk && !!r.limitations && <Text style={[s.muted, { marginTop: 6 }]}>{r.limitations}</Text>}
          {usable && trickOk && !!r.refilm_advice && <Text style={[s.muted, { marginTop: 6 }]}>Next clip: {r.refilm_advice}</Text>}
        </Card>

        {usable && trickOk && data.id && <Feedback id={data.id} />}

        <Btn title="Film the next try" onPress={() => { player.pause(); onAgain(); }} />
        <Btn title="Change trick" kind="secondary" onPress={() => { player.pause(); onChange(); }} />
      </ScrollView>
    </SafeAreaView>
  );
}

function Feedback({ id }) {
  const [sent, setSent] = useState(false);
  const [note, setNote] = useState('');
  const send = (feedback) => {
    setSent(true);
    fetch(`${API}/api/feedback`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, feedback, note }) }).catch(() => {});
  };
  if (sent) return <Card><Text style={s.body}>Thanks, noted.</Text></Card>;
  return (
    <Card>
      <Text style={s.cardTitle}>Was this fix right?</Text>
      <TextInput value={note} onChangeText={setNote} placeholder="Optional note" placeholderTextColor={C.text2} style={s.input} maxLength={300} />
      <View style={[s.seg, { marginTop: 10 }]}>
        {[['yes', 'Yes'], ['partly', 'Partly'], ['no', 'No']].map(([v, l]) => (
          <Pressable key={v} onPress={() => send(v)} style={s.segItem}><Text style={s.segText}>{l}</Text></Pressable>
        ))}
      </View>
    </Card>
  );
}

function SettingsScreen({ prefs, savePrefs, onBack }) {
  return (
    <SafeAreaView style={s.screen}>
      <ScrollView contentContainerStyle={s.pad}>
        <Pressable onPress={onBack} hitSlop={12}><Text style={s.link}>Back</Text></Pressable>
        <Text style={[s.h1, { marginTop: 10 }]}>Settings</Text>
        <Text style={s.label}>Stance</Text>
        <Segmented options={[['regular', 'Regular'], ['goofy', 'Goofy']]} value={prefs.stance} onChange={(v) => savePrefs({ stance: v })} />
        <Text style={s.label}>AI coaching permission</Text>
        <Card>
          <Text style={s.body}>{prefs.consent ? 'On: clips you analyze are sent to Claude by Anthropic for coaching.' : 'Off: TrickLab will ask before sending any clip.'}</Text>
          <Btn title={prefs.consent ? 'Withdraw permission' : 'Give permission'} kind="secondary" onPress={() => savePrefs({ consent: !prefs.consent })} />
        </Card>
        <Pressable onPress={() => Linking.openURL(`${API}/privacy`)}><Text style={s.link}>Privacy policy</Text></Pressable>
        <Pressable onPress={() => Linking.openURL(`${API}/support`)}><Text style={s.link}>Support</Text></Pressable>
        <Text style={[s.muted, { marginTop: 20 }]}>TrickLab {VERSION}</Text>
      </ScrollView>
    </SafeAreaView>
  );
}

// ---------- styles ----------
const s = StyleSheet.create({
  screen: { flex: 1, backgroundColor: C.canvas },
  pad: { paddingHorizontal: 18, paddingTop: 12, paddingBottom: 32 },
  brand: { color: C.accent, fontSize: 18, fontWeight: '800', letterSpacing: 0.5 },
  h1: { color: C.text, fontSize: 30, fontWeight: '800', lineHeight: 36 },
  body: { color: C.text, fontSize: 16, lineHeight: 23 },
  muted: { color: C.text2, fontSize: 15, lineHeight: 21 },
  label: { color: C.text2, fontSize: 13, fontWeight: '700', letterSpacing: 1, textTransform: 'uppercase', marginTop: 22, marginBottom: 8 },
  link: { color: C.accent, fontSize: 16, fontWeight: '600', marginTop: 12 },
  rowBetween: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  settingsIcon: { color: C.text2, fontSize: 15, fontWeight: '600' },
  btn: { minHeight: 54, borderRadius: 16, alignItems: 'center', justifyContent: 'center', marginTop: 12, paddingHorizontal: 16 },
  btnPrimary: { backgroundColor: C.accent },
  btnSecondary: { borderWidth: 1, borderColor: C.line },
  btnText: { fontSize: 18, fontWeight: '700' },
  seg: { flexDirection: 'row', gap: 8 },
  segItem: { flex: 1, minHeight: 48, borderRadius: 14, borderWidth: 1, borderColor: C.line, backgroundColor: C.surface, alignItems: 'center', justifyContent: 'center' },
  segItemOn: { backgroundColor: C.accent, borderColor: C.accent },
  segText: { color: C.text, fontSize: 16, fontWeight: '700' },
  card: { backgroundColor: C.surface, borderRadius: 16, padding: 16, marginTop: 12 },
  cardTitle: { color: C.text, fontSize: 20, fontWeight: '700', marginBottom: 6 },
  fixCard: { borderWidth: 2, borderColor: C.accent },
  fixLabel: { color: C.accent, fontSize: 13, fontWeight: '800', letterSpacing: 1, textTransform: 'uppercase' },
  cue: { color: C.text, fontSize: 22, fontWeight: '800', lineHeight: 28, marginVertical: 8 },
  pill: { alignSelf: 'flex-start', borderRadius: 999, paddingHorizontal: 12, paddingVertical: 6, marginTop: 8 },
  pillText: { color: C.canvas, fontWeight: '800', fontSize: 14 },
  video: { width: '100%', aspectRatio: 9 / 16, maxHeight: 420, backgroundColor: '#000', borderRadius: 16, marginTop: 14 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  phaseChip: { flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 40, paddingHorizontal: 12, borderRadius: 999, borderWidth: 1, backgroundColor: C.surface },
  phaseText: { color: C.text, fontSize: 15, fontWeight: '600' },
  dot: { width: 10, height: 10, borderRadius: 5, borderWidth: 2 },
  phaseRow: { paddingVertical: 10 },
  phaseName: { color: C.text, fontSize: 16, fontWeight: '700', marginBottom: 2 },
  input: { borderWidth: 1, borderColor: C.line, borderRadius: 12, color: C.text, paddingHorizontal: 12, minHeight: 44, fontSize: 16, marginTop: 6 },
  chip: { backgroundColor: 'rgba(0,0,0,0.55)', borderRadius: 999, paddingHorizontal: 14, paddingVertical: 10, borderWidth: 1, borderColor: 'rgba(255,255,255,0.25)' },
  chipOn: { backgroundColor: C.accent, borderColor: C.accent },
  chipText: { color: '#fff', fontSize: 15, fontWeight: '700' },
  focus: { position: 'absolute', top: 76, left: 16, right: 16, backgroundColor: 'rgba(0,0,0,0.6)', borderLeftWidth: 4, borderLeftColor: C.accent, borderRadius: 10, padding: 12 },
  focusText: { color: '#fff', fontSize: 15, lineHeight: 21 },
  frameGuide: { position: 'absolute', top: '18%', bottom: '26%', left: '8%', right: '8%', borderWidth: 2, borderStyle: 'dashed', borderColor: 'rgba(255,255,255,0.4)', borderRadius: 12, justifyContent: 'flex-end' },
  guideText: { color: 'rgba(255,255,255,0.85)', fontSize: 13, textAlign: 'center', marginBottom: -24 },
  bigCount: { position: 'absolute', top: '38%', alignSelf: 'center', color: '#fff', fontSize: 120, fontWeight: '800' },
  recBar: { position: 'absolute', bottom: 24, left: 0, right: 0, alignItems: 'center' },
  progressTrack: { width: '70%', height: 6, borderRadius: 3, backgroundColor: 'rgba(255,255,255,0.25)', marginBottom: 8, overflow: 'hidden' },
  progressFill: { height: 6, backgroundColor: C.accent },
  recTime: { color: '#fff', fontWeight: '700', marginBottom: 10 },
  recBtn: { width: 84, height: 84, borderRadius: 42, borderWidth: 4, borderColor: '#fff', alignItems: 'center', justifyContent: 'center' },
  recDot: { width: 64, height: 64, borderRadius: 32, backgroundColor: C.error },
  recStop: { width: 30, height: 30, borderRadius: 6, backgroundColor: C.error },
});
