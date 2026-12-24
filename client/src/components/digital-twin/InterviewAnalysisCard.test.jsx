import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import InterviewAnalysisCard from './InterviewAnalysisCard';

describe('InterviewAnalysisCard', () => {
  it('lists new dimensions as the labels the prompt asks for', () => {
    render(<InterviewAnalysisCard analysisResult={{ traitsUpdated: { communicationProfile: { formality: 4 } }, newDimensions: ['stress response'] }} />);
    expect(screen.getByText('1 trait category updated')).toBeInTheDocument();
    expect(screen.getByText('1 new dimension')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'New Dimensions' }));
    expect(screen.getByText('stress response')).toBeInTheDocument();
  });

  it('names each skipped document with the reason, also when none was saved', () => {
    render(<InterviewAnalysisCard analysisResult={{
      documentsCreated: [],
      documentsUpdated: [],
      documentsSkipped: [
        { filename: '../outside.md', reason: 'invalid_filename' },
        { filename: null, reason: 'invalid_filename' },
        { filename: 'EMPTY.md', reason: 'invalid_content' },
        { filename: 'FAILED.md', reason: 'save_failed' },
      ],
    }} />);
    expect(screen.getByText('4 docs not saved')).toBeInTheDocument();
    expect(screen.getByText('../outside.md skipped: its file name is not allowed')).toBeInTheDocument();
    expect(screen.getByText('Unnamed document skipped: its file name is not allowed')).toBeInTheDocument();
    expect(screen.getByText('EMPTY.md skipped: it had no content')).toBeInTheDocument();
    expect(screen.getByText('FAILED.md skipped: it could not be saved')).toBeInTheDocument();
  });
});
