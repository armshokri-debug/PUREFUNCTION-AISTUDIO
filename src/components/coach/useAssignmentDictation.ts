import { useEffect, useRef, useState } from 'react';

interface LocalRecognition {
  processLocally: boolean;
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((event: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onend: (() => void) | null;
  onerror: (() => void) | null;
  start(): void;
  abort(): void;
}
interface RecognitionApi {
  new (): LocalRecognition;
  available?(options: { langs: string[]; processLocally: true }): Promise<string>;
}

export function useAssignmentDictation(onTranscript: (text: string) => void) {
  const browser = window as Window & { SpeechRecognition?: RecognitionApi; webkitSpeechRecognition?: RecognitionApi };
  const api = browser.SpeechRecognition ?? browser.webkitSpeechRecognition;
  const supported = !!api?.available && 'processLocally' in api.prototype && window.isSecureContext;
  const active = useRef<{ recognition?: LocalRecognition; timer?: ReturnType<typeof setTimeout> } | undefined>(undefined);
  const [listening, setListening] = useState(false);
  const [status, setStatus] = useState('');

  function dispose() {
    const task = active.current;
    active.current = undefined;
    clearTimeout(task?.timer);
    if (!task?.recognition) return;
    task.recognition.onresult = null;
    task.recognition.onend = null;
    task.recognition.onerror = null;
    try { task.recognition.abort(); } catch { /* Already stopped. */ }
  }

  useEffect(() => dispose, []);

  function cancel() {
    dispose();
    setListening(false);
    setStatus('');
  }

  async function start() {
    if (!supported || active.current) return;
    const task: { recognition?: LocalRecognition; timer?: ReturnType<typeof setTimeout> } = {};
    active.current = task;
    const finish = (message: string) => {
      if (active.current !== task) return;
      dispose();
      setListening(false);
      setStatus(message);
    };
    setListening(true);
    setStatus('Checking on-device English dictation…');
    task.timer = setTimeout(() => finish('Dictation ended. You can type your request.'), 25000);
    try {
      const availability = await api.available!({ langs: ['en-US'], processLocally: true });
      if (active.current !== task) return;
      if (availability !== 'available') {
        finish('On-device English dictation is unavailable. Type your request below.');
        return;
      }
      const recognition = new api();
      task.recognition = recognition;
      recognition.lang = 'en-US';
      recognition.processLocally = true;
      if (recognition.processLocally !== true) throw Error('Local speech mode unavailable');
      recognition.continuous = false;
      recognition.interimResults = false;
      recognition.onresult = event => {
        if (active.current !== task) return;
        const text = Array.from(event.results, result => result[0]?.transcript ?? '').join(' ').trim().slice(0, 600);
        if (text) onTranscript(text);
        finish(text ? 'Transcription ready to edit.' : 'No speech recognized. Type your request below.');
      };
      recognition.onerror = () => finish('Dictation could not start or finish. Type your request below.');
      recognition.onend = () => finish('Listening ended. You can type your request.');
      recognition.start();
      setStatus('Listening on this device…');
    } catch {
      finish('Dictation is unavailable. Type your request below.');
    }
  }

  return { supported, listening, status, start, cancel };
}
