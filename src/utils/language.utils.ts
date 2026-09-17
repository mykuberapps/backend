/**
 * Language Utilities for ISO 639-1 Standardization
 * 
 * We use ISO 639-1 codes (2 characters) for storage.
 * FFmpeg/FFprobe often returns ISO 639-2 (3 characters).
 */

export const LANGUAGE_MAP_ISO2_TO_ISO1: Record<string, string> = {
  'eng': 'en',
  'hin': 'hi',
  'spa': 'es',
  'fra': 'fr',
  'deu': 'de',
  'ger': 'de',
  'jpn': 'ja',
  'kor': 'ko',
  'tam': 'ta',
  'tel': 'te',
  'ben': 'bn',
  'mar': 'mr',
  'kan': 'kn',
  'mal': 'ml',
  'pan': 'pa',
  'guj': 'gu',
  'ara': 'ar',
  'rus': 'ru',
  'por': 'pt',
  'ita': 'it',
  'zho': 'zh',
  'chi': 'zh',
  'und': 'und',
};

export const LANGUAGE_DISPLAY_NAMES: Record<string, string> = {
  'en': 'English',
  'hi': 'Hindi',
  'es': 'Spanish',
  'fr': 'French',
  'de': 'German',
  'ja': 'Japanese',
  'ko': 'Korean',
  'ta': 'Tamil',
  'te': 'Telugu',
  'bn': 'Bengali',
  'mr': 'Marathi',
  'kn': 'Kannada',
  'ml': 'Malayalam',
  'pa': 'Punjabi',
  'gu': 'Gujarati',
  'ar': 'Arabic',
  'ru': 'Russian',
  'pt': 'Portuguese',
  'it': 'Italian',
  'zh': 'Chinese',
  'und': 'Original Audio',
};

/**
 * Standardizes a language name or code to ISO 639-1.
 * Example: "English" -> "en", "hin" -> "hi", "Hindi" -> "hi"
 */
export function standardizeLanguage(input: string): string {
  if (!input) return 'en';
  
  const clean = input.toLowerCase().trim();
  
  // 1. Check if it's already a valid ISO 639-1 code
  if (LANGUAGE_DISPLAY_NAMES[clean]) return clean;
  
  // 2. Check if it's an ISO 639-2 code from FFmpeg
  if (LANGUAGE_MAP_ISO2_TO_ISO1[clean]) return LANGUAGE_MAP_ISO2_TO_ISO1[clean];
  
  // 3. Check by display name
  for (const [code, name] of Object.entries(LANGUAGE_DISPLAY_NAMES)) {
    if (name.toLowerCase() === clean) return code;
  }
  
  // Fallback to input or 'en'
  return clean.length === 2 ? clean : 'en';
}

/**
 * Gets the display name for an ISO 639-1 code.
 */
export function getLanguageName(code: string): string {
  return LANGUAGE_DISPLAY_NAMES[code.toLowerCase()] || code.toUpperCase();
}
