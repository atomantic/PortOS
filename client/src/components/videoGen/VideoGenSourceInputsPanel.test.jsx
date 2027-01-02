import { useState } from 'react';
import { describe, it, expect } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import VideoGenSourceInputsPanel from './VideoGenSourceInputsPanel';
import { getGoogleVideoModel, GOOGLE_DEFAULT_VIDEO_MODEL } from '../../lib/googleVideoModels.js';
import { getRunwayVideoModel } from '../../lib/runwayVideoModels.js';

const NINE = Array.from({ length: 9 }, (_, i) => `ref-${i + 1}.png`);

// The reference list lives here, as it does in the form, so it outlives a model change.
function Form({ lane, model = {}, runway = {}, google = {} }) {
  const [files, setFiles] = useState(NINE);
  return (
    <VideoGenSourceInputsPanel
      lane={lane}
      model={{ visibleModels: [], ...model }}
      sampler={{}}
      frames={{}}
      keyframes={{}}
      extend={{}}
      audio={{}}
      ic={{}}
      references={{
        referenceImageFiles: files,
        referenceVideoIds: [],
        referenceAudioFiles: [],
        removeReferenceImage: (i) => setFiles((prev) => prev.filter((_, idx) => idx !== i)),
      }}
      fal={{}}
      runway={{ runwayInputs: {}, ...runway }}
      higgsfield={{}}
      google={google}
      rendersOffMachine
      onBrowse={() => {}}
      weights={{}}
    />
  );
}

describe('VideoGenSourceInputsPanel reference pictures after a model change', () => {
  it('marks the rows past the new model limit as not sent and leaves them listed', () => {
    const googleModel = getGoogleVideoModel(GOOGLE_DEFAULT_VIDEO_MODEL);
    expect(googleModel.maxReferenceImages).toBe(3);
    render(<Form lane={{ mode: 'text', isGoogle: true }} google={{ googleModel }} />);
    expect(screen.getAllByText('Not sent: this model takes 3')).toHaveLength(6);
    expect(screen.getAllByRole('button', { name: /^Remove reference image/ })).toHaveLength(9);
    expect(screen.queryByText(/kept but not sent/)).toBeNull();
  });

  it('says a model that takes none keeps the pictures, restores them on a change back and can remove them', () => {
    const lane = { mode: 'image', isRunway: true };
    const takesNone = { runwayModel: getRunwayVideoModel('gen4.5') };
    const takesSome = { runwayModel: getRunwayVideoModel('seedance2_5') };
    const { rerender } = render(<Form lane={lane} runway={takesNone} />);
    expect(screen.getByRole('status').textContent).toBe('9 reference pictures are kept but not sent. Runway Gen-4.5 takes none.');

    rerender(<Form lane={lane} runway={takesSome} />);
    expect(screen.getAllByRole('button', { name: /^Remove reference image/ })).toHaveLength(9);
    expect(screen.queryByText(/not sent/i)).toBeNull();

    rerender(<Form lane={lane} runway={takesNone} />);
    fireEvent.click(screen.getByRole('button', { name: 'Remove them' }));
    expect(screen.queryByText(/kept but not sent/)).toBeNull();

    rerender(<Form lane={lane} runway={takesSome} />);
    expect(screen.queryByRole('button', { name: /^Remove reference image/ })).toBeNull();
  });
});
