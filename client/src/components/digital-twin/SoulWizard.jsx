import ProgressBar from '../ui/ProgressBar.jsx';
import { useEffect, useRef, useState } from 'react';
import {
  ChevronRight,
  ChevronLeft,
  User,
  Heart,
  MessageSquare,
  GitBranch,
  Shield,
  Check,
  RefreshCw,
  Sparkles
} from '../icons';
import { createDigitalTwinDocument } from '../../services/apiDigitalTwin.js';
import toast from '../ui/Toast';
import { FormField } from '../ui/FormField';
import UnsavedChangesConfirm from '../ui/UnsavedChangesConfirm';
import useDraftExit from '../../hooks/useDraftExit.js';

const WIZARD_STEPS = [
  {
    id: 'identity',
    title: 'Identity Basics',
    description: 'Who are you?',
    icon: User,
    fields: [
      { id: 'name', label: 'Name', placeholder: 'Your name', type: 'text' },
      { id: 'role', label: 'Primary Role', placeholder: 'e.g., Software Engineer, Designer, Writer', type: 'text' },
      { id: 'oneLiner', label: 'One-liner', placeholder: 'Describe yourself in one sentence', type: 'text' }
    ]
  },
  {
    id: 'values',
    title: 'Core Values',
    description: 'What matters most to you?',
    icon: Heart,
    fields: [
      { id: 'value1', label: 'Value 1', placeholder: 'e.g., Intellectual honesty', type: 'text' },
      { id: 'value2', label: 'Value 2', placeholder: 'e.g., Continuous learning', type: 'text' },
      { id: 'value3', label: 'Value 3', placeholder: 'e.g., Craftsmanship', type: 'text' }
    ]
  },
  {
    id: 'communication',
    title: 'Communication Style',
    description: 'How do you communicate?',
    icon: MessageSquare,
    fields: [
      { id: 'tone', label: 'Preferred Tone', placeholder: 'e.g., Direct but warm, formal, casual', type: 'text' },
      { id: 'feedback', label: 'Feedback Preference', placeholder: 'How do you like to receive feedback?', type: 'text' },
      { id: 'verbosity', label: 'Verbosity', placeholder: 'e.g., Concise, detailed, depends on context', type: 'text' }
    ]
  },
  {
    id: 'decisions',
    title: 'Decision Making',
    description: 'How do you make choices?',
    icon: GitBranch,
    fields: [
      { id: 'speed', label: 'Decision Speed', placeholder: 'Quick decider or deliberate thinker?', type: 'text' },
      { id: 'approach', label: 'Approach', placeholder: 'e.g., Data-driven, intuition-guided, balanced', type: 'text' },
      { id: 'risk', label: 'Risk Tolerance', placeholder: 'How comfortable are you with uncertainty?', type: 'text' }
    ]
  },
  {
    id: 'boundaries',
    title: 'Non-Negotiables',
    description: 'What should your twin never do?',
    icon: Shield,
    fields: [
      { id: 'boundary1', label: 'Boundary 1', placeholder: 'What behavior is unacceptable?', type: 'text' },
      { id: 'boundary2', label: 'Boundary 2', placeholder: 'What topic should be avoided?', type: 'text' },
      { id: 'irritant', label: 'Pet Peeve', placeholder: 'What communication style irritates you?', type: 'text' }
    ]
  }
];

export default function SoulWizard({ onComplete, onCancel }) {
  const [currentStep, setCurrentStep] = useState(0);
  const [formData, setFormData] = useState({});
  const [saving, setSaving] = useState(false);
  const stepHeadingRef = useRef(null);
  // Seeded with the initial step so mount (and StrictMode's re-run) never steals focus;
  // only a real step transition moves focus to the new step's heading.
  const focusedStepRef = useRef(currentStep);

  useEffect(() => {
    if (focusedStepRef.current === currentStep) return;
    focusedStepRef.current = currentStep;
    stepHeadingRef.current?.focus();
  }, [currentStep]);

  const step = WIZARD_STEPS[currentStep];
  const StepIcon = step.icon;
  const isLastStep = currentStep === WIZARD_STEPS.length - 1;
  const progress = ((currentStep + 1) / WIZARD_STEPS.length) * 100;

  const updateField = (fieldId, value) => {
    setFormData({
      ...formData,
      [step.id]: {
        ...(formData[step.id] || {}),
        [fieldId]: value
      }
    });
  };

  // A step counts as filled in (and may be left via Next) once any of its fields has text.
  const isStepFilled = (s) => s.fields.some(f => formData[s.id]?.[f.id]?.trim());
  const canProceed = () => isStepFilled(step);
  const draft = useDraftExit(!saving && WIZARD_STEPS.some(isStepFilled));

  const filledLines = (fields, format) => fields
    .filter(([, value]) => value?.trim())
    .map(([label, value]) => format(label, value))
    .join('\n');
  const listItem = (label, value) => `- **${label}**: ${value}`;

  const generateSoulDocument = () => {
    const { identity = {}, values = {}, communication = {}, decisions = {}, boundaries = {} } = formData;

    return `# Soul Document

## Identity

${filledLines([['Name', identity.name], ['Role', identity.role], ['One-liner', identity.oneLiner]], (label, value) => `**${label}:** ${value}`)}

## Core Values

${values.value1 ? `1. **${values.value1}**` : ''}
${values.value2 ? `2. **${values.value2}**` : ''}
${values.value3 ? `3. **${values.value3}**` : ''}

## Communication Style

${filledLines([['Preferred Tone', communication.tone], ['Feedback Preference', communication.feedback], ['Verbosity', communication.verbosity]], listItem)}

## Decision Making

${filledLines([['Decision Speed', decisions.speed], ['Approach', decisions.approach], ['Risk Tolerance', decisions.risk]], listItem)}

## Non-Negotiables

${boundaries.boundary1 ? `- **Boundary**: ${boundaries.boundary1}` : ''}
${boundaries.boundary2 ? `- **Avoid**: ${boundaries.boundary2}` : ''}
${boundaries.irritant ? `- **Pet Peeve**: ${boundaries.irritant}` : ''}

---
*Generated via Soul Creation Wizard*
`.trim();
  };

  const handleComplete = async () => {
    setSaving(true);
    const content = generateSoulDocument();

    try {
      await createDigitalTwinDocument({
        filename: 'SOUL.md',
        title: 'Soul',
        category: 'core',
        content
      }, { silent: true });

      toast.success('Soul document created!');
      onComplete();
    } catch (err) {
      toast.error(`Could not create the soul document: ${err.message}`);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="bg-port-card rounded-lg border border-port-accent/30 p-4 sm:p-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-6">
        <div className="flex items-center gap-3">
          <Sparkles className="w-6 h-6 text-port-accent shrink-0" />
          <h2 className="text-lg sm:text-xl font-bold text-white">Create Your Soul</h2>
        </div>
        <button
          onClick={() => draft.leave(onCancel)}
          className="text-gray-400 hover:text-white py-2 min-h-[40px]"
        >
          Skip for now
        </button>
      </div>

      <UnsavedChangesConfirm guard={draft.exit} question="Discard the answers you typed?" label="Discard the typed answers" onDiscard={draft.discard} className="mb-6" variant="box" />

      {/* Progress Bar */}
      <div className="mb-6">
        <div className="flex items-center justify-between text-sm text-gray-400 mb-2">
          <span>Step {currentStep + 1} of {WIZARD_STEPS.length}</span>
          <span>{Math.round(progress)}% complete</span>
        </div>
        <ProgressBar
          percent={progress}
          label="Soul setup progress"
          valueText={`${Math.round(progress)}% complete`}
          track="border"
          size="md"
        />
      </div>

      {/* Step Header */}
      <div className="flex items-center gap-3 sm:gap-4 mb-6">
        <div className="p-2.5 sm:p-3 rounded-lg bg-port-accent/20 shrink-0" aria-hidden="true">
          <StepIcon className="w-5 h-5 sm:w-6 sm:h-6 text-port-accent" />
        </div>
        <div className="min-w-0">
          <h3
            ref={stepHeadingRef}
            tabIndex={-1}
            className="rounded-sm text-base sm:text-lg font-semibold text-white focus-visible:outline-2 focus-visible:outline-port-accent"
          >
            {step.title}
          </h3>
          <p className="text-sm text-gray-400">{step.description}</p>
        </div>
      </div>

      {/* Fields */}
      <div className="space-y-4 mb-6">
        {step.fields.map(field => (
          <FormField key={field.id} label={field.label}>
            <input
              type={field.type}
              value={formData[step.id]?.[field.id] || ''}
              onChange={(e) => updateField(field.id, e.target.value)}
              placeholder={field.placeholder}
              className="w-full px-4 py-3 min-h-[44px] bg-port-bg border border-port-border rounded-lg text-white placeholder-gray-500 focus:outline-hidden focus:border-port-accent"
            />
          </FormField>
        ))}
      </div>

      {/* Navigation */}
      <div className="flex flex-col-reverse sm:flex-row items-stretch sm:items-center justify-between gap-3">
        <button
          onClick={() => setCurrentStep(Math.max(0, currentStep - 1))}
          disabled={currentStep === 0}
          className="flex items-center justify-center gap-2 px-4 py-3 min-h-[44px] text-gray-400 hover:text-white disabled:opacity-50 disabled:cursor-not-allowed"
        >
          <ChevronLeft size={18} />
          Back
        </button>

        {isLastStep ? (
          <button
            onClick={handleComplete}
            disabled={saving || !canProceed()}
            className="flex items-center justify-center gap-2 px-6 py-3 min-h-[48px] bg-port-success text-white rounded-lg hover:bg-port-success/80 disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {saving ? (
              <>
                <RefreshCw className="w-4 h-4 animate-spin" />
                Creating...
              </>
            ) : (
              <>
                <Check size={18} />
                Create Soul
              </>
            )}
          </button>
        ) : (
          <button
            onClick={() => setCurrentStep(Math.min(WIZARD_STEPS.length - 1, currentStep + 1))}
            disabled={!canProceed()}
            className="port-btn port-btn-primary flex gap-2 min-h-[48px] px-6 py-3"
          >
            Next
            <ChevronRight size={18} />
          </button>
        )}
      </div>

      {/* Step Indicators */}
      <div className="flex flex-wrap items-center justify-center gap-1 mt-6">
        {WIZARD_STEPS.map((s, index) => {
          const isCompleted = index !== currentStep && isStepFilled(s);
          return (
            <button
              key={s.id}
              onClick={() => setCurrentStep(index)}
              aria-label={`Go to step ${index + 1}: ${s.title}${isCompleted ? ' (completed)' : ''}`}
              aria-current={index === currentStep ? 'step' : undefined}
              className="min-h-[44px] min-w-[44px] flex items-center justify-center"
            >
              {/* Completed dots carry a check so their state isn't conveyed by color alone. */}
              <span
                aria-hidden="true"
                className={`w-4 h-4 rounded-full flex items-center justify-center transition-colors ${
                  index === currentStep
                    ? 'bg-port-accent'
                    : isCompleted
                    ? 'bg-port-success'
                    : 'bg-port-border'
                }`}
              >
                {isCompleted && <Check className="w-3 h-3 text-white" />}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
