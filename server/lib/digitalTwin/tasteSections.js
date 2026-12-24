/**
 * Static taste-questionnaire sections and pure question-text lookups.
 *
 * Shared by the questionnaire service and the AESTHETICS.md renderer so
 * neither imports the other.
 */
import { compareNewerWins } from '../lwwTimestamp.js';


// Each section has core questions and conditional follow-ups.
// Follow-ups trigger when a core answer matches certain keywords/conditions.
export const TASTE_SECTIONS = {
  movies: {
    label: 'Movies & Film',
    description: 'Your relationship with cinema — what resonates visually, emotionally, narratively',
    icon: 'Film',
    color: 'red',
    questions: [
      {
        id: 'movies-core-1',
        text: 'Name 3-5 films you consider near-perfect. What specifically makes each one resonate with you?',
        type: 'text',
        followUps: [
          {
            id: 'movies-fu-visual',
            trigger: 'visual|cinematography|shot|color|frame|aesthetic|look',
            text: 'You mentioned visual elements. Do you gravitate more toward naturalistic cinematography (handheld, available light) or highly stylized/composed frames? Any specific directors of photography whose work you love?'
          },
          {
            id: 'movies-fu-narrative',
            trigger: 'story|narrative|character|plot|writing|dialogue',
            text: 'You value narrative craft. Do you prefer tight, economical storytelling or sprawling, layered narratives? Are you drawn to ambiguity or resolution?'
          },
          {
            id: 'movies-fu-mood',
            trigger: 'mood|atmosphere|feeling|tone|vibe|haunting|intense',
            text: 'Atmosphere matters to you. Describe the ideal emotional texture of a film that really grabs you — dark and brooding? Electric and frenetic? Meditative and slow?'
          }
        ]
      },
      {
        id: 'movies-core-2',
        text: 'What genres or styles do you actively avoid in film, and why?',
        type: 'text',
        followUps: [
          {
            id: 'movies-fu-exception',
            trigger: 'except|but|unless|sometimes|one|though',
            text: 'It sounds like there are exceptions to your avoidance. What is it about those exceptions that overcomes your usual resistance?'
          }
        ]
      },
      {
        id: 'movies-core-3',
        text: 'Think about the last film that genuinely surprised you or changed how you see something. What was it and what shifted?',
        type: 'text',
        followUps: []
      }
    ]
  },
  music: {
    label: 'Music & Sound',
    description: 'How you use music — background, active listening, emotional regulation, cognitive tool',
    icon: 'Music',
    color: 'green',
    questions: [
      {
        id: 'music-core-1',
        text: 'Describe your music taste in terms of what it does for you functionally. What do you listen to when you need to focus? To energize? To decompress?',
        type: 'text',
        followUps: [
          {
            id: 'music-fu-focus',
            trigger: 'focus|concentrate|work|deep|flow|code|write',
            text: 'For focus music — do you need something without lyrics, or can you tune out vocals? Do you prefer repetitive/minimal textures or complex evolving soundscapes?'
          },
          {
            id: 'music-fu-energy',
            trigger: 'energy|pump|gym|run|workout|drive|hype',
            text: 'For energy music — is it the tempo that matters most, or the emotional intensity? Name a track that always delivers.'
          }
        ]
      },
      {
        id: 'music-core-2',
        text: 'What artists or albums have had a lasting impact on your musical identity? The ones you return to across years.',
        type: 'text',
        followUps: [
          {
            id: 'music-fu-era',
            trigger: 'teen|young|college|childhood|growing up|first|early',
            text: 'Formative music is powerful. Has your taste evolved significantly since then, or do those early influences still define your core preference?'
          }
        ]
      },
      {
        id: 'music-core-3',
        text: 'What sounds, instruments, or production styles do you find actively unpleasant or grating?',
        type: 'text',
        followUps: []
      }
    ]
  },
  visual_art: {
    label: 'Visual Art & Design',
    description: 'What you find beautiful, compelling, or worth staring at — from fine art to UI design',
    icon: 'Palette',
    color: 'violet',
    questions: [
      {
        id: 'visual-core-1',
        text: 'Minimalist or maximalist? Where do you fall on this spectrum and why? Think about the spaces, screens, and objects you surround yourself with.',
        type: 'text',
        followUps: [
          {
            id: 'visual-fu-minimal',
            trigger: 'minimal|clean|simple|less|sparse|white space|negative space',
            text: 'Within minimalism, there are flavors — Japanese wabi-sabi (imperfect, organic), Scandinavian (warm functional), or Swiss/Bauhaus (geometric precision). Which resonates most?'
          },
          {
            id: 'visual-fu-maximal',
            trigger: 'maximal|bold|busy|layer|complex|rich|ornate|detail',
            text: 'Within maximalism — are you drawn to controlled density (like intricate patterns or data-dense dashboards) or exuberant chaos (like street art or collage)?'
          }
        ]
      },
      {
        id: 'visual-core-2',
        text: 'What color palettes or color combinations make you feel something? Both ones you love and ones you find repulsive.',
        type: 'text',
        followUps: [
          {
            id: 'visual-fu-dark',
            trigger: 'dark|black|moody|shadow|contrast|neon',
            text: 'You lean toward darker palettes. Is this about drama/contrast, or about comfort/coziness? Do you prefer pure black backgrounds or very dark grays/blues?'
          },
          {
            id: 'visual-fu-warm',
            trigger: 'warm|earth|natural|wood|brown|amber|terracotta|sunset',
            text: 'You gravitate toward warm tones. Is there a natural material or environment that captures your ideal color world? Desert, forest, coastline?'
          }
        ]
      },
      {
        id: 'visual-core-3',
        text: 'Name a design movement, artist, or visual style that you feel genuinely represents your aesthetic sensibility.',
        type: 'text',
        followUps: []
      }
    ]
  },
  architecture: {
    label: 'Architecture & Spaces',
    description: 'The built environments that make you feel at home, inspired, or in awe',
    icon: 'Building',
    color: 'amber',
    questions: [
      {
        id: 'arch-core-1',
        text: 'Describe your ideal living space. Not what you can afford — what you would build if constraints didn\'t exist. Materials, light, layout, relationship to outdoors.',
        type: 'text',
        followUps: [
          {
            id: 'arch-fu-light',
            trigger: 'light|window|glass|sun|bright|open|natural light',
            text: 'Natural light is important to you. Do you prefer dramatic directional light (like a cathedral) or diffuse even illumination? Floor-to-ceiling glass or carefully placed apertures?'
          },
          {
            id: 'arch-fu-material',
            trigger: 'concrete|wood|steel|stone|brick|glass|material',
            text: 'You mentioned specific materials. Do you prefer raw/exposed materials (concrete, steel) or finished/refined surfaces? Is tactile quality important?'
          }
        ]
      },
      {
        id: 'arch-core-2',
        text: 'What architectural styles or environments make you uncomfortable or feel wrong? Think about spaces where you feel anxious, uninspired, or trapped.',
        type: 'text',
        followUps: []
      },
      {
        id: 'arch-core-3',
        text: 'Think about a building or space you visited that left a lasting impression. What was it and why did it affect you?',
        type: 'text',
        followUps: [
          {
            id: 'arch-fu-sacred',
            trigger: 'church|temple|museum|library|sacred|spiritual|awe',
            text: 'Sounds like you respond to spaces with a sense of reverence or gravity. Is this about scale, silence, age, or something else? Do secular spaces ever achieve this for you?'
          }
        ]
      }
    ]
  },
  food: {
    label: 'Food & Culinary',
    description: 'Your relationship with food — flavor profiles, cuisines, dining experiences, cooking philosophy',
    icon: 'UtensilsCrossed',
    color: 'orange',
    questions: [
      {
        id: 'food-core-1',
        text: 'What cuisines or flavor profiles do you find yourself craving most often? Be specific — not just "Italian" but what about it.',
        type: 'text',
        followUps: [
          {
            id: 'food-fu-spice',
            trigger: 'spic|heat|chili|pepper|hot|szechuan|thai|indian|capsaicin',
            text: 'You gravitate toward heat/spice. Is it about the endorphin rush, the complexity it adds, or the cultural context? Do you have a preferred type of heat (bright chili vs deep smoky)?'
          },
          {
            id: 'food-fu-umami',
            trigger: 'umami|savory|depth|ferment|miso|soy|mushroom|rich|broth',
            text: 'You appreciate deep savory flavors. Do you actively seek out fermented foods? How do you feel about acquired-taste ingredients like fish sauce, natto, or blue cheese?'
          }
        ]
      },
      {
        id: 'food-core-2',
        text: 'Do you cook? If so, describe your cooking style — improvisational or recipe-following, simple or ambitious, comfort food or experimental?',
        type: 'text',
        followUps: [
          {
            id: 'food-fu-improv',
            trigger: 'improv|experiment|invent|no recipe|freestyle|whatever|fridge',
            text: 'You cook intuitively. What are your go-to base ingredients or flavor building blocks that you always have on hand?'
          }
        ]
      },
      {
        id: 'food-core-3',
        text: 'Describe the ideal dining experience. Is it about the food quality, the setting, the company, the ritual? What matters most?',
        type: 'text',
        followUps: []
      }
    ]
  },
  fashion: {
    label: 'Fashion & Texture',
    description: 'Material preferences, tactile comfort, color wardrobe, style identity',
    icon: 'Shirt',
    color: 'pink',
    questions: [
      {
        id: 'fashion-core-1',
        text: 'What materials or fabrics do you gravitate toward? Think about what feels right against your skin, what you reach for instinctively — cotton, linen, wool, synthetics, leather?',
        type: 'text',
        followUps: [
          {
            id: 'fashion-fu-texture',
            trigger: 'texture|soft|rough|smooth|feel|tactile|touch|sensory',
            text: 'Tactile experience matters to you. Do you choose clothing primarily by how it feels, or is visual appearance more important? Are there textures you absolutely cannot tolerate?'
          },
          {
            id: 'fashion-fu-natural',
            trigger: 'natural|organic|linen|cotton|wool|silk|sustainable|eco',
            text: 'You lean toward natural materials. Is this about comfort, ethics, aesthetics, or all three? Do you actively avoid synthetics?'
          }
        ]
      },
      {
        id: 'fashion-core-2',
        text: 'Describe your color wardrobe — what colors dominate your closet? Where do you fall on the formality spectrum, from athleisure to tailored?',
        type: 'text',
        followUps: [
          {
            id: 'fashion-fu-minimal',
            trigger: 'minimalist|capsule|neutral|black|simple|uniform|same',
            text: 'You favor a minimalist wardrobe approach. Is this about decision fatigue, aesthetic conviction, or practicality? Do you have a signature look or uniform?'
          },
          {
            id: 'fashion-fu-color',
            trigger: 'color|bright|pattern|print|bold|statement|express',
            text: 'You use color expressively. Do you dress for mood, season, or self-expression? Are there colors you associate with specific feelings or identities?'
          }
        ]
      },
      {
        id: 'fashion-core-3',
        text: 'How would you describe your style identity? What fashion movements, eras, or anti-fashion positions resonate with you? What do you refuse to wear?',
        type: 'text',
        followUps: [
          {
            id: 'fashion-fu-vintage',
            trigger: 'vintage|retro|thrift|secondhand|era|classic|timeless',
            text: 'You connect with vintage or classic style. Is there a specific era that defines your aesthetic? Do you actively seek out vintage pieces, or is it more about the timeless quality?'
          }
        ]
      }
    ]
  },
  digital: {
    label: 'Digital & Interface',
    description: 'Dark/light mode, information density, tool aesthetics, digital environment preferences',
    icon: 'Monitor',
    color: 'cyan',
    questions: [
      {
        id: 'digital-core-1',
        text: 'Dark mode or light mode — and why? How do you feel about information density on screen? Do you prefer spacious layouts or packed dashboards? What about animations and transitions?',
        type: 'text',
        followUps: [
          {
            id: 'digital-fu-darkmode',
            trigger: 'dark mode|dark theme|dark|night|black background|oled',
            text: 'You prefer dark interfaces. Is it about eye comfort, aesthetics, or focus? Do you prefer true black (#000) or dark gray? How do you feel about pure white text on dark backgrounds vs softer contrast?'
          },
          {
            id: 'digital-fu-minimal',
            trigger: 'minimal|clean|simple|spacious|breathing room|whitespace',
            text: 'You value visual breathing room. Does this extend to your desktop, file organization, and browser tabs? Or is the preference purely about UI design?'
          },
          {
            id: 'digital-fu-dense',
            trigger: 'dense|packed|data|dashboard|information|everything visible|power user',
            text: 'You like information-dense interfaces. Is this about efficiency, control, or the satisfaction of seeing everything at once? Name a tool that gets information density right for you.'
          }
        ]
      },
      {
        id: 'digital-core-2',
        text: 'What software tools feel genuinely good to use — not just functional, but aesthetically satisfying? What makes them feel that way?',
        type: 'text',
        followUps: [
          {
            id: 'digital-fu-craft',
            trigger: 'craft|polish|attention to detail|animation|smooth|responsive|fast',
            text: 'You appreciate software craftsmanship. How much does performance (speed, responsiveness) factor into your aesthetic experience of software vs visual design alone?'
          },
          {
            id: 'digital-fu-cluttered',
            trigger: 'cluttered|bloated|heavy|slow|electron|ugly|hate',
            text: 'You have strong negative reactions to certain software aesthetics. Is it the visual clutter, the performance overhead, or the feeling of disrespect for your attention?'
          }
        ]
      },
      {
        id: 'digital-core-3',
        text: 'Describe your ideal notification and attention style. How do you manage digital interruptions? What does your ideal digital environment look like in terms of focus and distraction?',
        type: 'text',
        followUps: [
          {
            id: 'digital-fu-focus',
            trigger: 'focus|distraction|notification|dnd|do not disturb|quiet|silence|zen',
            text: 'You actively manage digital attention. Do you use specific tools or systems for this? Is your approach about discipline, environment design, or both?'
          }
        ]
      }
    ]
  }
};

export function findQuestionDef(sectionId, questionId) {
  const config = TASTE_SECTIONS[sectionId];
  if (!config) return null;

  for (const q of config.questions) {
    if (q.id === questionId) return q;
    for (const fu of q.followUps) {
      if (fu.id === questionId) return fu;
    }
  }
  return null;
}

/**
 * The one question-text resolver. A personalized question has no static
 * definition, so its stored `generatedQuestion` wins; otherwise fall back to
 * the static definition and finally the opaque id.
 */
export function resolveQuestionText(sectionId, response) {
  return response.generatedQuestion
    || findQuestionDef(sectionId, response.questionId)?.text
    || response.questionId;
}

/** Every static question text of a section, follow-ups included. */
export const sectionQuestionTexts = (sectionId) => (TASTE_SECTIONS[sectionId]?.questions || [])
  .flatMap((question) => [question.text, ...question.followUps.map((followUp) => followUp.text)]);

export const answerStamp = (response) => response.updatedAt || response.answeredAt;

/** Whether `response` was given or edited after a section reset, so the reset does not cover it. */
export const answeredAfter = (response, resetAt) => compareNewerWins(answerStamp(response), resetAt);
