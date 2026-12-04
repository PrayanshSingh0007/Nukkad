import type { Dash } from '../game/game.ts';

interface Props {
  dash: Dash;
  onSignal: (side: 'left' | 'right') => void;
  onHazards: () => void;
  onCruise: () => void;
  onLights: () => void;
}

/**
 * The car's controls by the speedometer: turn signal arrows (green, blinking while on), the
 * hazard button, cruise control (with its set speed) and the headlights. Keys: Z / C, X, V, L.
 */
export function DashControls({ dash, onSignal, onHazards, onCruise, onLights }: Props) {
  const lit = (side: 'left' | 'right'): boolean => dash.blink && (dash.indicator === side || dash.indicator === 'hazard');
  const lights = dash.headlights === null ? 'AUTO' : dash.headlights ? 'ON' : 'OFF';
  return (
    <>
      <div className="dash dashLeft">
        <button type="button" className={`dashButton signal${dash.indicator === 'left' ? ' armed' : ''}${lit('left') ? ' lit' : ''}`} onClick={() => onSignal('left')} title="Left turn signal (Z)" aria-label="Left turn signal">
          ◀
        </button>
        <button type="button" className={`dashButton hazard${dash.indicator === 'hazard' ? ' armed' : ''}${dash.indicator === 'hazard' && dash.blink ? ' lit' : ''}`} onClick={onHazards} title="Hazard lights (X)" aria-label="Hazard lights">
          ▲
        </button>
      </div>
      <div className="dash dashRight">
        <button type="button" className={`dashButton signal${dash.indicator === 'right' ? ' armed' : ''}${lit('right') ? ' lit' : ''}`} onClick={() => onSignal('right')} title="Right turn signal (C)" aria-label="Right turn signal">
          ▶
        </button>
        <button type="button" className={`dashButton cruise${dash.cruise !== null ? ' armed' : ''}`} onClick={onCruise} title="Cruise control (V); brake to switch off" aria-label="Cruise control">
          <small>CRUISE</small>
          {dash.cruise !== null ? <strong>{dash.cruise}</strong> : <strong>OFF</strong>}
        </button>
        <button type="button" className={`dashButton lights${dash.headlights ? ' armed' : ''}`} onClick={onLights} title="Headlights (L): auto, on, off" aria-label="Headlights">
          <small>LIGHTS</small>
          <strong>{lights}</strong>
        </button>
      </div>
    </>
  );
}
