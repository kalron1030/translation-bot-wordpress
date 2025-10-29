require('dotenv').config();
const { App, ExpressReceiver } = require('@slack/bolt');
const axios = require('axios');
const FormData = require('form-data');
const sharp = require('sharp');
const path = require('path');
const translationSystem = require('./translation_system');

// Gemini API SDK (조건부 로드)
let GoogleGenerativeAI;
try {
  GoogleGenerativeAI = require('@google/generative-ai').GoogleGenerativeAI;
} catch (error) {
  console.log('Gemini API SDK not available, using OpenAI only');
}

// Express 서버 사용
const receiver = new ExpressReceiver({
  signingSecret: process.env.SLACK_SIGNING_SECRET
});

const app = new App({
  token: process.env.SLACK_BOT_TOKEN,
  receiver
});

// 정적 페이지 제공: 번역 도구 HTML (API 키 없이 사용)
receiver.app.get('/translator', (req, res) => {
  res.sendFile(path.join(__dirname, 'translator_baseball_table_added.html'));
});

// 공용 설정 파일 제공
receiver.app.get('/translation_config.js', (req, res) => {
  res.sendFile(path.join(__dirname, 'translation_config.js'));
});

// 백엔드 프록시 번역 API (클라이언트에서 직접 키 노출 금지)
receiver.app.post('/api/translate', async (req, res) => {
  try {
    // 간단한 JSON body 파서 (추가 의존성 없이)
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', async () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        const payload = raw ? JSON.parse(raw) : {};
        const text = typeof payload.text === 'string' ? payload.text : '';
        const targetLang = payload.targetLang === 'Korean' ? 'Korean' : 'English';
        const result = await translateText(text, targetLang);
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ result }));
      } catch (parseErr) {
        res.statusCode = 400;
        res.end(JSON.stringify({ error: 'Invalid JSON body' }));
      }
    });
  } catch (error) {
    res.statusCode = 500;
    res.end(JSON.stringify({ error: error.message }));
  }
});

// 입력이 한국어인지 판별하는 함수
function isKorean(text) {
  return /[ㄱ-ㅎ|ㅏ-ㅣ|가-힣]/.test(text);
}

// 악센트/분음 부호가 포함된 단어를 감지하는 함수
function hasAccentOrDiacritics(text) {
  // 악센트 부호: á, é, í, ó, ú, à, è, ì, ò, ù, â, ê, î, ô, û, ã, õ, ç, ñ 등
  // 분음 부호: ä, ë, ï, ö, ü, ÿ 등
  return /[àáâãäåæçèéêëìíîïðñòóôõöøùúûüýþÿ]/i.test(text);
}

// 질문인지 판별하는 함수
function isQuestion(text) {
  const trimmed = text.trim();
  
  // 한국어 질문 패턴
  const koreanQuestionPatterns = [
    /[?？]$/,  // 물음표로 끝남
    /[야지까나니어아]\?$/,  // 한국어 질문 어미로 끝남
    /^(어떻게|언제|어디서|왜|뭐|누가|무엇|어느|어떤|몇)/,  // 질문어로 시작
    /(어떻게|언제|어디서|왜|뭐|누가|무엇|어느|어떤|몇).*[야지까나니어아]\?$/,  // 질문어 + 질문어미
    /[가-힣]+[야지까나니어아]\?$/,  // 한글 + 질문어미
    /[가-힣]*\s*[야지까나니어아]\?$/,  // 한글 + 공백 + 질문어미
  ];
  
  // 영어 질문 패턴
  const englishQuestionPatterns = [
    /[?？]$/,  // 물음표로 끝남
    /^(what|when|where|why|how|who|which|whose|whom)/i,  // 영어 질문어로 시작
    /^(is|are|was|were|do|does|did|have|has|had|can|could|will|would|should|may|might)/i,  // 조동사로 시작
  ];
  
  // 한국어 질문 패턴 확인
  for (const pattern of koreanQuestionPatterns) {
    if (pattern.test(trimmed)) {
      return true;
    }
  }
  
  // 영어 질문 패턴 확인
  for (const pattern of englishQuestionPatterns) {
    if (pattern.test(trimmed)) {
      return true;
    }
  }
  
  return false;
}

// 번역 방향을 결정하는 함수 (지능적 판단 버전)
function determineTranslationDirection(text) {
  // 한글, 일본어, 영어 문자 수 계산
  const koreanCount = (text.match(/[가-힣]/g) || []).length;
  const japaneseCount = (text.match(/[あ-んア-ン]/g) || []).length;
  const englishCount = (text.match(/[a-zA-Z]/g) || []).length;
  
  // 고정 번역 딕셔너리는 이제 프롬프트의 가이드라인에 포함되어 있으므로 제거
  // const hasFixedTranslation = Object.keys(fixedTranslations).some(kor => 
  //   text.includes(kor)
  // );
  
  // 특수문자나 기호가 포함된 경우 (>>, ->, →, /, 등)
  const hasSpecialChars = /[>→\/\-\+\*]/.test(text);
  
  // 지능적 판단 로직
  // 고정 번역 딕셔너리는 이제 프롬프트의 가이드라인에 포함되어 있으므로 제거
  // if (hasFixedTranslation) {
  //   // 고정 번역이 있으면 무조건 영어로 번역
  //   return "English";
  // }
  
  if (hasSpecialChars && (koreanCount > 0 || japaneseCount > 0)) {
    // 특수문자 + 한글/일본어가 있으면 영어로 번역 (예: "가슴로고 >> KILLS", "こんにちは >> Hello")
    return "English";
  }
  
  // 일본어가 포함된 경우 영어로 번역
  if (japaneseCount > 0) {
    return "English";
  }
  
  // 기존 로직 (문자 수 기반)
  if ((koreanCount + japaneseCount) > englishCount) {
    return "English";
  } else if (englishCount > (koreanCount + japaneseCount)) {
    return "Korean";
  } else {
    // 동일한 경우: 한글/일본어가 있으면 영어로, 영어만 있으면 한국어로
    return (koreanCount > 0 || japaneseCount > 0) ? "English" : "Korean";
  }
}

// 특정 단어를 빨간색으로 강조하는 함수
function highlightWord(text, word) {
  return text.replace(new RegExp(word, 'g'), `*${word}*`);
}

// 번역 후 띄어쓰기 보존 함수
function preserveSpacing(originalText, translatedText) {
  // 원본 텍스트의 띄어쓰기 패턴을 분석
  const originalWords = originalText.trim().split(/\s+/);
  const translatedWords = translatedText.trim().split(/\s+/);
  
  // 번역된 텍스트가 원본보다 단어가 적으면 띄어쓰기 보존 시도
  if (translatedWords.length < originalWords.length) {
    // 원본의 띄어쓰기 패턴을 최대한 유지
    let result = translatedText;
    
    // 연속된 공백을 하나로 정리하되, 단어 경계는 보존
    result = result.replace(/\s+/g, ' ').trim();
    
    // 특별한 경우: "sideBack" -> "side Back" 같은 패턴 복원 시도
    // 대문자로 시작하는 단어 앞에 공백 추가
    result = result.replace(/([a-z])([A-Z])/g, '$1 $2');
    
    return result;
  }
  
  return translatedText;
}

// 번역 전 텍스트 정리 함수 (개선된 버전)
function cleanTextForTranslation(text) {
  // 특수 기호 안의 내용을 임시로 보존
  const preservedContent = [];
  let preservedIndex = 0;
  
  // (()) 안의 내용을 임시로 저장
  let cleanedText = text.replace(/\(\(([^()]*)\)\)/g, (match, content) => {
    preservedContent.push(content);
    return `__PRESERVED_${preservedIndex++}__`;
  });
  
  // 악센트/분음 부호가 포함된 단어들을 임시로 보존
  const words = cleanedText.split(/\s+/);
  const processedWords = words.map(word => {
    if (hasAccentOrDiacritics(word)) {
      const placeholder = `__ACCENT_${preservedIndex++}__`;
      preservedContent.push(word);
      return placeholder;
    }
    return word;
  });
  cleanedText = processedWords.join(' ');
  
  // 특수문자 처리 개선: 중요한 특수문자는 보존, 불필요한 것만 제거
  cleanedText = cleanedText
    .replace(/-->|->|→/g, ' >> ')  // 화살표를 일관된 형태로
    .replace(
      /[^\w\s가-힣あ-んア-ン_><=+\-*/%@#$&|^~?!.,;:"'()\[\]{}★☆彡（）：＞＜？。【】●]/g,
      ' '
    )  // 【 】 ● 포함한 주요 특수문자 보존
    .replace(/\s+/g, ' ')  // 연속된 공백을 하나로
    .trim();
  
  // 보존된 내용을 원래대로 복원
  preservedContent.forEach((content, index) => {
    cleanedText = cleanedText.replace(`__PRESERVED_${index}__`, `((${content}))`);
    cleanedText = cleanedText.replace(`__ACCENT_${index}__`, content);
  });
  
  return cleanedText;
}

// 신조어/구어체 번역 지침
const SLANG_INSTRUCTION = `
KOREAN SLANG & COLLOQUIAL EXPRESSIONS:
- Detect and translate Korean slang or colloquial expressions into natural, conversational English
- Examples: "말이지"→"you know", "ㅇㅋ"→"OK, got it", "ㅋㅋ"→"lol", "그렇지"→"right"
- For casual expressions like "말이징", "있잖아", "봐" → use "you know", "well", "see", "look"
- For informal agreement like "그렇지", "맞지" → use "right", "exactly", "that's right"
- For demonstratives like "그거", "이거" → use "that thing", "this thing", "that", "this"
- If you're unsure about a slang term, translate meaningfully in context
- Preserve the casual, friendly tone when appropriate
- Use conversational English that matches the original Korean casual style

EMOTION & TONE TRANSLATION:
- Translate based on context and emotional tone, not just literal meaning
- "그건 좀 에바야" → "That's too much" (과장/부정적)
- "진짜?" → "Really?" (놀람/의아함)
- "아 진짜" → "Oh come on" (짜증/불만)
- "대박" → "Amazing" (놀람/감탄)
- "헐" → "Wow" (놀람)
- "ㅠㅠ" → "(crying)" (슬픔/아쉬움)
- "ㅋㅋ" → "lol" (웃음)
- "ㅎㅎ" → "haha" (웃음)
- Match the emotional intensity and tone of the original Korean expression
- Use appropriate English expressions that convey the same feeling and attitude

CRITICAL MEASUREMENT & UNIT PRESERVATION:
- NEVER remove or change measurement units (cm, mm, m, km, kg, g, ml, l, inch, ft, yd, px, pt, em, rem, vw, vh, %, °C, °F, etc.)
- NEVER separate numbers from their units (e.g., "5cm" must stay "5cm", not "5 cm" or "5")
- NEVER change measurement patterns like "5cm x 27cm" to "5 x 27" or "5 27"
- ALWAYS preserve exact measurement formats: "5cm x 27cm" → "5cm x 27cm"
- ALWAYS preserve mathematical operations with units: "10mm + 5mm" → "10mm + 5mm"
- ALWAYS preserve unit combinations: "5cmx27cm" → "5cm x 27cm" (only add space around x)
- NEVER translate units to different measurement systems unless explicitly requested
- ALWAYS maintain precision in measurements - do not round or approximate
- ALWAYS preserve decimal values with units: "5.5cm" → "5.5cm"
- ALWAYS preserve unit abbreviations exactly as written

SYMBOLS & FORMATTING:
- If text contains symbols, icons, or emojis, translate only the Korean text parts
- Ignore arrows (-->), emojis, and other non-text elements
- Focus on translating actual Korean words and phrases
- Preserve the original meaning while cleaning up unnecessary symbols
- CRITICAL: Preserve all mathematical symbols (+, -, *, /, =, x) exactly as they appear
- CRITICAL: Preserve all measurement-related symbols and formatting

SPACING & WORD BOUNDARIES:
- CRITICAL: Maintain proper spacing between words - do NOT concatenate words
- CRITICAL: Preserve original word boundaries and spacing patterns
- CRITICAL: If input has spaces between words, output must have spaces between words
- CRITICAL: Do not merge separate words into single words (e.g., "side Back" must stay "side Back", not "sideBack")
- CRITICAL: Preserve compound words and phrases as they appear in the original
- CRITICAL: Maintain proper spacing around translated terms and phrases

LANGUAGE TERMS TRANSLATION:
- IMPORTANT: When you see "한글" or "한국어", translate it as "Korean" (not "Hangul")
- IMPORTANT: Do not use romanized versions of Korean words (e.g., "한글" should be "Korean", not "Hangul")
- IMPORTANT: Translate language names properly: "한글" → "Korean", "한국어" → "Korean"
- IMPORTANT: Never transliterate Korean words to English pronunciation
- CRITICAL: For any Korean word that has a proper English equivalent, use the English word, not romanized pronunciation
- CRITICAL: Common Korean words should be translated to their English meanings, not romanized
- CRITICAL: Avoid romanization for Korean words that have clear English translations
`;

// 새로운 번역 시스템을 사용하는 translateText 함수
async function translateText(text, targetLang) {
  if (!text || text.trim() === '') {
    return "";
  }
  
  // 번역하지 않을 경우
  if (targetLang === "None") {
    return text; // 원본 그대로 반환
  }
  
  // 새로운 번역 시스템 사용
  return await translationSystem.translatePipeline(text, targetLang);
}

// 기존 translateText 함수 (백업용)
async function translateText_old(text, targetLang) {
  if (!text || text.trim() === '') {
    return "";
  }
  
  // 번역하지 않을 경우
  if (targetLang === "None") {
    return text; // 원본 그대로 반환
  }
  
  // 번역 전 텍스트 정리
  const cleanedText = cleanTextForTranslation(text);
  
  // 고정 번역 딕셔너리는 이제 프롬프트의 가이드라인에 포함되어 있으므로 제거
  // const trimmedText = cleanedText.trim();
  // if (fixedTranslations[trimmedText]) {
  //   return fixedTranslations[trimmedText];
  // }

  // 질문 여부 확인
  const isQuestionText = isQuestion(text);
  
  // 번역 방향에 따른 프롬프트 생성 (간소화된 가이드라인만 포함)
  let prompt;
  if (targetLang === "English") {
    // 한국어/일본어 → 영어 번역
    prompt = `Translate the following Korean/Japanese text to natural English:

"${cleanedText}"

Instructions:
- Translate to natural, fluent English
- CRITICAL: Maintain proper spacing between words - do NOT concatenate words
- CRITICAL: Preserve original word boundaries and spacing patterns
- CRITICAL: If input has spaces between words, output must have spaces between words
- CRITICAL: Do not merge separate words into single words (e.g., "side Back" must stay "side Back", not "sideBack")
- Keep technical terms and proper nouns as appropriate
- Preserve the original meaning and context
- Use proper English grammar and punctuation
- If there are English words already present, keep them as is
- IMPORTANT: Preserve all special symbols and formatting exactly as they appear
- Do not translate or change: arrows (>, >>, -->, ->, →), mathematical symbols (+, -, *, /, =), punctuation marks, numbers, or any non-text elements
- These symbols often indicate technical specifications, measurements, or formatting instructions
- Pay special attention to color/material change indicators like "A>B" or "A>>B"

CRITICAL MEASUREMENT & UNIT PRESERVATION:
- NEVER remove or change measurement units (cm, mm, m, km, kg, g, ml, l, inch, ft, yd, px, pt, em, rem, vw, vh, %, °C, °F, etc.)
- NEVER separate numbers from their units (e.g., "5cm" must stay "5cm", not "5 cm" or "5")
- NEVER change measurement patterns like "5cm x 27cm" to "5 x 27" or "5 27"
- ALWAYS preserve exact measurement formats: "5cm x 27cm" → "5cm x 27cm"
- ALWAYS preserve mathematical operations with units: "10mm + 5mm" → "10mm + 5mm"
- ALWAYS preserve unit combinations: "5cmx27cm" → "5cm x 27cm" (only add space around x)
- NEVER translate units to different measurement systems unless explicitly requested
- ALWAYS maintain precision in measurements - do not round or approximate
- ALWAYS preserve decimal values with units: "5.5cm" → "5.5cm"
- ALWAYS preserve unit abbreviations exactly as written

LANGUAGE TERMS TRANSLATION:
- IMPORTANT: When you see "한글" or "한국어", translate it as "Korean" (not "Hangul")
- IMPORTANT: Do not use romanized versions of Korean words (e.g., "한글" should be "Korean", not "Hangul")
- IMPORTANT: Translate language names properly: "한글" → "Korean", "한국어" → "Korean"
- IMPORTANT: Never transliterate Korean words to English pronunciation
- CRITICAL: For any Korean word that has a proper English equivalent, use the English word, not romanized pronunciation
- CRITICAL: Common Korean words should be translated to their English meanings, not romanized
- CRITICAL: Avoid romanization for Korean words that have clear English translations

ACCENT/DIACRITIC PRESERVATION:
- CRITICAL: If you see any words with accent marks or diacritics (like résumé, naïve, café, piñata, etc.), keep them EXACTLY as they are
- NEVER translate or modify words that contain special characters like á, é, í, ó, ú, à, è, ì, ò, ù, â, ê, î, ô, û, ã, õ, ç, ñ, ä, ë, ï, ö, ü, ÿ
- These words are proper nouns, technical terms, or foreign words that must remain unchanged

Return ONLY the translated text, no explanations

Translation:`;
  } else {
    // 영어 → 한국어 번역
    prompt = `Translate the following English text to natural Korean:

"${cleanedText}"

Instructions:
- Translate to natural, fluent Korean
- CRITICAL: Maintain proper spacing between words - do NOT concatenate words
- CRITICAL: Preserve original word boundaries and spacing patterns
- CRITICAL: If input has spaces between words, output must have spaces between words
- CRITICAL: Do not merge separate words into single words
- Keep technical terms and proper nouns as appropriate
- Preserve the original meaning and context
- Use proper Korean grammar and punctuation
- If there are Korean words already present, keep them as is
- IMPORTANT: Preserve all special symbols and formatting exactly as they appear
- Do not translate or change: arrows (>, >>, -->, ->, →), mathematical symbols (+, -, *, /, =), punctuation marks, numbers, or any non-text elements
- These symbols often indicate technical specifications, measurements, or formatting instructions
- Pay special attention to color/material change indicators like "A>B" or "A>>B"

CRITICAL MEASUREMENT & UNIT PRESERVATION:
- NEVER remove or change measurement units (cm, mm, m, km, kg, g, ml, l, inch, ft, yd, px, pt, em, rem, vw, vh, %, °C, °F, etc.)
- NEVER separate numbers from their units (e.g., "5cm" must stay "5cm", not "5 cm" or "5")
- NEVER change measurement patterns like "5cm x 27cm" to "5 x 27" or "5 27"
- ALWAYS preserve exact measurement formats: "5cm x 27cm" → "5cm x 27cm"
- ALWAYS preserve mathematical operations with units: "10mm + 5mm" → "10mm + 5mm"
- ALWAYS preserve unit combinations: "5cmx27cm" → "5cm x 27cm" (only add space around x)
- NEVER translate units to different measurement systems unless explicitly requested
- ALWAYS maintain precision in measurements - do not round or approximate
- ALWAYS preserve decimal values with units: "5.5cm" → "5.5cm"
- ALWAYS preserve unit abbreviations exactly as written

LANGUAGE TERMS TRANSLATION:
- IMPORTANT: When you see "Korean" or "English", translate it as "한국어" or "영어" (not "코리안" or "잉글리시")
- IMPORTANT: Do not use romanized versions of English words
- IMPORTANT: Translate language names properly: "Korean" → "한국어", "English" → "영어"
- IMPORTANT: Never transliterate English words to Korean pronunciation

Return ONLY the translated text, no explanations

Translation:`;
  }

  try {
    // Gemini API 호출 (Google AI SDK 사용)
    const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
    const model = genAI.getGenerativeModel({ model: "gemini-2.5-flash" });
    
    const result = await model.generateContent(prompt);
    const response = await result.response;
    const translatedText = response.text().trim();
    
    // 번역 결과가 빈 경우에만 원본 반환
    if (!translatedText) {
      return cleanedText;
    }
    
    // 번역 후 띄어쓰기 보존 처리
    const finalText = preserveSpacing(cleanedText, translatedText);
    
    return finalText;
    
  } catch (error) {
    console.error('Gemini API 오류:', error);
    return cleanedText; // 번역 실패 시 원본 반환
  }
}

// 한국어 오타 교정 함수
function correctTypos(text) {
  const typoCorrections = {
    '좌쭉': '좌측',
    '로양': '로얄',
    '낵': '넥',
    '태두리': '테두리',
    '테두리': '테두리',
    '넥타이': '넥타이',
    '로얄블루': '로얄 블루',
    '로얄 블루': '로얄 블루',
    '좌측': '좌측',
    '우측': '우측',
    '상단': '상단',
    '하단': '하단',
    '중앙': '중앙',
    '가운데': '가운데',
    '테두리선': '테두리선',
    '테두리 선': '테두리선',
    '외곽선': '외곽선',
    '외곽 선': '외곽선',
    '윤곽선': '윤곽선',
    '윤곽 선': '윤곽선',
    '경계선': '경계선',
    '경계 선': '경계선',
    '구분선': '구분선',
    '구분 선': '구분선',
    '분할선': '분할선',
    '분할 선': '분할선',
    '구분': '구분',
    '분할': '분할',
    '나누기': '나누기',
    '나누다': '나누다',
    '분리': '분리',
    '분리하다': '분리하다',
    '구분하다': '구분하다',
    '분할하다': '분할하다',

    // 사용자 추가 오타
    '점부이미지': '첨부이미지',
    '푸두': '후드',
    '후두': '후드',
    '가숨로고': '가슴로고',
    '사숨로고': '가슴로고',
    '샤츠': '셔츠',
    '횐색': '흰색'
  };

  let correctedText = text;
  
  // 오타 교정 적용
  for (const [typo, correction] of Object.entries(typoCorrections)) {
    correctedText = correctedText.replace(new RegExp(typo, 'g'), correction);
  }
  
  // 추가적인 일반적인 오타 패턴 교정 (줄바꿈 보존)
  correctedText = correctedText
    .replace(/\b([가-힣])\1{2,}\b/g, '$1$1') // 같은 글자 3번 이상 반복 → 2번으로
    .replace(/[ \t]+/g, ' ') // 연속된 공백을 하나로 (탭 포함, 줄바꿈 제외)
    .replace(/([가-힣])[ \t]+([가-힣])/g, '$1$2'); // 한글 사이 불필요한 공백 제거 (줄바꿈 제외)
  
  return correctedText;
}

// [신규], [수정] 감지 및 영어 변환 함수
function parseHeader(text) {
  const lines = text.split('\n');
  
  // 헤더 라인과 팀명 섹션까지만 확인
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    
    // 헤더 라인 확인 (독립된 라인만)
    if (/^(신규|수정|\[신규\]|\[수정\]|【신규】|【수정】)$/.test(line)) {
      if (line.includes('수정')) return 'EDIT';
      if (line.includes('신규')) return 'NEW';
    }
    
    // 팀명 섹션 확인 (디자인 요청사항 라벨이 나오기 전까지)
    if (line.startsWith('디자인 요청사항:')) {
      // 디자인 요청사항 라벨이 나오면 중단
      break;
    } else if (line.startsWith('팀명:')) {
      // 팀명 라인에서 신규/수정 확인
      if (line.includes('수정')) return 'EDIT';
      if (line.includes('신규')) return 'NEW';
      continue;
    } else if (line && line.trim()) {
      // 팀명 다음 라인들에서 신규/수정 확인 (라인 끝에 있는 경우도 포함)
      // 단, 팀명 라벨이 나온 직후의 라인은 제외
      if (i > 0 && lines[i-1].trim().startsWith('팀명:')) {
        // 팀명 라벨 다음 라인은 팀명의 연속으로 간주
        continue;
      }
      if (line.includes('수정') || /\s*수정\s*$/i.test(line)) return 'EDIT';
      if (line.includes('신규') || /\s*신규\s*$/i.test(line)) return 'NEW';
    }
  }
  
  return '';
}

// 개선된 입력 파싱 함수 (라벨 뒤 같은 줄 텍스트도 포함)
function parseSections(text) {
  const lines = text.split('\n');
  let team = '', main = '', scope = '';
  let current = null;

  for (let line of lines) {
    const trimmed = line.trim();
    // 헤더 단어만 있는 라인 건너뛰기
    if (/^(신규|수정|\[신규\]|\[수정\]|【신규】|【수정】)$/.test(trimmed)) {
      continue;
    }
    
    // 요청부위 라벨 확인
    if (trimmed.startsWith('요청부위:')) {
      current = 'scope';
      scope = trimmed.replace(/^요청부위:/, '').trim();
      continue;
    }
    
    // 의뢰 부위 확인 (팀명 위에 있는 경우, 라벨이 없는 경우)
    if (!team && !main && !scope && trimmed && !trimmed.startsWith('팀명:') && !trimmed.startsWith('디자인 요청사항:') && !trimmed.startsWith('요청부위:')) {
      // 팀명 위에 있는 첫 번째 내용을 의뢰 부위로 인식
      scope = trimmed;
      continue;
    }
    
    if (trimmed.startsWith('팀명:')) {
      current = 'team';
      let teamContent = trimmed.replace(/^팀명:/, '').trim();
      // 팀명에 신규/수정이 포함되어 있으면 헤더로 인식하고 다음부터는 요청사항으로 처리
      if (teamContent.includes('수정') || teamContent.includes('신규')) {
        // 신규/수정 제거하고 팀명에 추가
        teamContent = teamContent.replace(/\s*(신규|수정)\s*$/i, '').trim();
        team = teamContent;
        // 팀명에 신규/수정이 있었으면 바로 main 모드로 전환 (다음 내용이 디자인 요청사항)
        current = 'main';
      } else {
        // 팀명 끝에 있는 신규/수정 제거
        teamContent = teamContent.replace(/\s*(신규|수정)\s*$/i, '').trim();
        team = teamContent;
      }
    } else if (trimmed.startsWith('디자인 요청사항:')) {
      current = 'main';
      main = trimmed.replace(/^디자인 요청사항:/, '').trim();
    } else if (current === 'team' && trimmed) {
      // 팀명 다음에 오는 내용 처리
      if (trimmed.startsWith('디자인 요청사항:')) {
        // 디자인 요청사항 라벨이면 main으로 전환
        current = 'main';
        main = trimmed.replace(/^디자인 요청사항:/, '').trim();
      } else if (/\s*(신규|수정)\s*$/i.test(trimmed)) {
        // 신규/수정으로 끝나는 라인이면 팀명에 추가하고 다음부터는 요청사항으로 처리
        team += (team ? '\n' : '') + trimmed;
        current = 'main';
      } else {
        // 그 외의 경우는 팀명에 추가
        team += (team ? '\n' : '') + trimmed;
      }
    } else if (current === 'scope' && trimmed) {
      // 요청부위 다음에 오는 내용 처리
      if (trimmed.startsWith('팀명:')) {
        // 팀명 라벨이면 team으로 전환
        current = 'team';
        let teamContent = trimmed.replace(/^팀명:/, '').trim();
        if (teamContent.includes('수정') || teamContent.includes('신규')) {
          teamContent = teamContent.replace(/\s*(신규|수정)\s*$/i, '').trim();
          team = teamContent;
          current = 'main';
        } else {
          teamContent = teamContent.replace(/\s*(신규|수정)\s*$/i, '').trim();
          team = teamContent;
        }
      } else if (trimmed.startsWith('디자인 요청사항:')) {
        // 디자인 요청사항 라벨이면 main으로 전환
        current = 'main';
        main = trimmed.replace(/^디자인 요청사항:/, '').trim();
      } else {
        // 그 외의 경우는 요청부위에 추가
        scope += (scope ? '\n' : '') + trimmed;
      }
    } else if (current === 'main' && trimmed) {
      main += (main ? '\n' : '') + trimmed;
    } else if (trimmed && !current) {
      // 팀명이나 디자인 요청사항 라벨이 없는 경우, 독립된 신규/수정 라인인지 확인
      if (/^(신규|수정|\[신규\]|\[수정\]|【신규】|【수정】)$/.test(trimmed)) {
        // 독립된 헤더 라인이면 건너뛰기
        continue;
      } else {
        // 그 외의 경우는 디자인 요청사항으로 처리
        current = 'main';
        main = trimmed;
      }
    }
  }
  return { team: team.trim(), main: main.trim(), scope: scope.trim() };
}

// 번역 전, 빈 줄은 제외하고 숫자만 있는 줄은 그대로, 나머지만 번역
async function translateLinesPreserveNumbers(lines, targetLang) {
  const filtered = lines.filter(line => line.trim() !== '');
  return Promise.all(
    filtered.map(async (line) => {
      // 숫자만 있는 줄이거나 특정 단어가 포함된 줄은 그대로 유지
      if (/^\d+$/.test(line.trim()) || line.includes('유진식')) {
        return line;
      } else {
        return await translateText(line, targetLang);
      }
    })
  );
}

// 고정 번역 딕셔너리는 이제 프롬프트의 가이드라인에 포함되어 있으므로 제거
// const fixedTranslations = { ... };

// 고정 번역 딕셔너리 관련 함수들은 이제 프롬프트의 가이드라인에 포함되어 있으므로 제거
// function applyFixedTranslations(text) { ... }
// function preprocessFixedWords(text) { ... }
// function postprocessFixedWords(text, placeholders) { ... }



// 이미지 화질 최적화 함수 (Sharp 사용)
async function optimizeImageQuality(imageBuffer, fileType) {
  try {
    if (fileType.includes('png')) {
      // PNG 파일: 화질을 낮춰서 파일 크기 감소
      return await sharp(imageBuffer)
        .png({ 
          quality: 60,  // 화질을 60%로 낮춤
          compressionLevel: 9,  // 최대 압축
          progressive: true  // 점진적 PNG
        })
        .toBuffer();
    } else if (fileType.includes('jpeg') || fileType.includes('jpg')) {
      // JPEG 파일: 화질을 낮춰서 파일 크기 감소
      return await sharp(imageBuffer)
        .jpeg({ 
          quality: 60,  // 화질을 60%로 낮춤
          progressive: true,  // 점진적 JPEG
          mozjpeg: true  // MozJPEG 압축으로 더 작은 파일 크기
        })
        .toBuffer();
    } else {
      // 기타 이미지 형식은 원본 반환
      return imageBuffer;
    }
  } catch (error) {
    console.error('이미지 화질 최적화 실패:', error.message);
    return imageBuffer; // 실패 시 원본 반환
  }
}

// 양식 제외 채널 목록
const formExcludedChannels = ['C093DNNBQFM', 'C08SQRZ30GY', 'C09A0J0GJ95', 'C0929A1EKJN', 'C08UQQMV56Y', 'C08SHAH2W90'];

// 메시지 이벤트 처리
app.event('message', async ({ event, client, context, say }) => {
  try {
    // 번역과 무관한 이벤트는 무시
    if (
      event.subtype === 'bot_message' ||
      event.subtype === 'message_changed' ||
      event.subtype === 'message_deleted' ||
      !event.text
    ) return;

    const text = event.text || '';
    const files = event.files || [];
    
    // 맨션 처리: 맨션은 보존하고 나머지 텍스트만 번역
    let hasMention = false;
    let mentionText = '';
    let contentText = text;
    
    if (text.includes('<@')) {
      hasMention = true;
      // 맨션 부분과 내용 부분 분리
      const mentionMatch = text.match(/^(<@[^>]+>)\s*(.*)$/);
      if (mentionMatch) {
        mentionText = mentionMatch[1];
        contentText = mentionMatch[2];
      }
    }
    
    // 양식 제외 채널에서는 무조건 번역만 처리
    if (formExcludedChannels.includes(event.channel)) {
      // 맨션이 있으면 내용만 번역
      if (hasMention && !contentText.trim()) {
        return; // 맨션만 있고 내용이 없으면 번역하지 않음
      }
      
      // 번역할 텍스트 결정
      const textToTranslate = hasMention ? contentText : text;
      
      // 번역 방향 결정
      const targetLang = determineTranslationDirection(textToTranslate);
      if (targetLang === "None") return;
      
      const correctedText = isKorean(textToTranslate) ? correctTypos(textToTranslate) : textToTranslate;
      const trimmedText = correctedText.trim();
      // 고정 번역 딕셔너리는 이제 프롬프트의 가이드라인에 포함되어 있으므로 직접 번역
      let processedText = correctedText;
      processedText = processedText
        .replace(/-->|->|→/g, ' >> ')
        .replace(/\s+/g, ' ')  // 연속된 공백을 하나로 정리
        .trim();
      
      const hasKorean = /[가-힣]/.test(processedText);
      const hasJapanese = /[あ-んア-ン]/.test(processedText);
      let translatedContent;
      if (hasKorean || hasJapanese || targetLang === "Korean") {
        translatedContent = await translateText(processedText, targetLang);
      } else {
        translatedContent = processedText;
      }
      
      // 최종 결과: 맨션이 있으면 맨션 + 번역된 내용, 없으면 번역된 내용만
      const final = hasMention ? `${mentionText} ${translatedContent}` : translatedContent;
      const isThreadReply = !!event.thread_ts;
      const resultTitle = targetLang === "English" ? "*Translation*" : "*번역 결과*";
      const blocks = [
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: `${resultTitle}\n> ${final}`
          }
        }
      ];
      await client.chat.postMessage({
        channel: event.channel,
        text: `${resultTitle.replace(/\*/g, '')}: ${final}`,
        blocks,
        thread_ts: isThreadReply ? event.thread_ts : undefined,
        token: context.botToken
      });
      return;
    }

    // 헤더 파싱 및 본문 정리
    const header = parseHeader(text);
    let bodyText = text;
    const firstLine = text.split('\n')[0].trim();
    // 헤더가 독립된 라인일 경우에만 해당 라인을 제거
    if (/^(신규|수정|\[신규\]|\[수정\]|【신규】|【수정】)$/.test(firstLine)) {
      bodyText = text.split('\n').slice(1).join('\n').trim();
    }
    
    const { team, main, scope } = parseSections(bodyText);

    // 양식 체크: 팀명이나 요청사항 중 하나라도 있으면 카드 생성
    const isForm = team !== '' || main !== '';

    // 맨션이 있으면 내용만 번역 (양식이어도)
    if (hasMention && !contentText.trim()) {
      return; // 맨션만 있고 내용이 없으면 번역하지 않음
    }

    // 전체 문장에서 한글과 영문자의 개수를 세어 번역 방향 결정
    const textToAnalyze = hasMention ? contentText : text;
    const targetLang = determineTranslationDirection(textToAnalyze);

    if (isForm) {
      // 1. 오타 먼저 교정
      const correctedMainLines = main.split('\n').map(line => isKorean(line) ? correctTypos(line) : line);
      
      // 2. 고정 번역 딕셔너리는 이제 프롬프트의 가이드라인에 포함되어 있으므로 직접 번역
      const translatedMainLines = correctedMainLines.map(line => {
        // 특수문자 처리 개선: 화살표를 일관된 형태로
        let processedLine = line
          .replace(/-->|->|→/g, ' >> ')
          .replace(/\s+/g, ' ')
          .trim();
        
        // 단어 사이 공백 정리 (한글-영어, 영어-한글 경계)
        processedLine = processedLine
          .replace(/([가-힣])([A-Za-z])/g, '$1 $2')  // 한글 다음 영어
          .replace(/([A-Za-z])([가-힣])/g, '$1 $2')  // 영어 다음 한글
          .replace(/\s+/g, ' ')  // 연속된 공백을 하나로
          .trim();
        
        return processedLine;
      });
      
      // 3. 고정 번역 후 남은 텍스트 번역 (한글 또는 숫자+한글이 있는 경우)
      const finalMainLines = await Promise.all(
        translatedMainLines.map(async (line) => {
          // 이미 모두 영어로 번역되었거나 빈 줄이면 그대로 반환
          if (!line.trim()) {
            return line;
          }
          // 한글/일본어가 있거나, 영어→한국어 번역이 필요한 경우 번역
          if (/[가-힣]/.test(line) || /[あ-んア-ン]/.test(line) || targetLang === "Korean") {
            return await translateText(line, targetLang);
          }
          return line;
        })
      );

      // 4. 빈 줄 필터링
      const mainList = finalMainLines.filter(line => line.trim() !== '');

      // 특정 단어가 포함된 줄은 번역하지 않고 빨간색으로 강조
      const highlightedMainList = mainList.map(line => {
        if (line.includes('유진식')) {
          return highlightWord(line, '유진식');
        }
        return line;
      });

      // 5. scope 번역 처리
      let translatedScope = scope;
      if (scope && scope.trim()) {
        // 고정 번역 딕셔너리는 이제 프롬프트의 가이드라인에 포함되어 있으므로 직접 번역
        let processedScope = scope
          .replace(/-->|->|→/g, ' >> ')
          .replace(/\s+/g, ' ')
          .trim();
        
        // 한글/일본어가 있거나, 영어→한국어 번역이 필요한 경우 번역
        if (/[가-힣]/.test(processedScope) || /[あ-んア-ン]/.test(processedScope) || targetLang === "Korean") {
          translatedScope = await translateText(processedScope, targetLang);
        } else {
          translatedScope = processedScope;
        }
      }

      // 현재 시간을 한국 시간으로 변환
      const now = new Date();
      const koreaTime = new Date(now.getTime() + (9 * 60 * 60 * 1000));
      const formattedDate = koreaTime.toLocaleString('ko-KR', {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit'
      });

      // 파일 블록 생성 함수
      const createFileBlocks = async (files) => {
        if (!files || files.length === 0) return [];
        
        const fileBlocks = [];
        
        for (const file of files) {
          const fileType = file.mimetype || '';
          
          // 이미지 파일인 경우 화질 최적화 후 재업로드
          if (fileType.startsWith('image/')) {
            try {
              console.log(`이미지 화질 최적화 중: ${file.name}`);
              
              // 원본 이미지 다운로드
              const imageResponse = await axios.get(file.url_private, {
                headers: {
                  'Authorization': `Bearer ${context.botToken}`
                },
                responseType: 'arraybuffer'
              });
              
              // 화질 최적화 (해상도 유지)
              const optimizedBuffer = await optimizeImageQuality(imageResponse.data, fileType);
              
              // 최적화된 이미지를 다시 업로드
              const formData = new FormData();
              formData.append('file', optimizedBuffer, {
                filename: file.name || 'optimized_image.jpg',
                contentType: fileType
              });
              formData.append('channels', event.channel);
              formData.append('title', `${file.name || 'Image'} (Optimized)`);
              
              const uploadResponse = await axios.post('https://slack.com/api/files.upload', formData, {
                headers: {
                  'Authorization': `Bearer ${context.botToken}`,
                  ...formData.getHeaders()
                }
              });
              
              if (uploadResponse.data.ok) {
                fileBlocks.push({
                  type: "image",
                  image_url: uploadResponse.data.file.url_private,
                  alt_text: `${file.name || "Image"} (Optimized)`
                });
                console.log(`이미지 화질 최적화 완료: ${file.name}`);
              } else {
                console.error('최적화된 이미지 업로드 실패:', uploadResponse.data.error);
                // 최적화 실패 시 원본 사용
                fileBlocks.push({
                  type: "image",
                  image_url: file.url_private || file.permalink,
                  alt_text: file.name || "Attached Image"
                });
              }
            } catch (error) {
              console.error('이미지 최적화 중 오류:', error.message);
              // 오류 발생 시 원본 사용
              fileBlocks.push({
                type: "image",
                image_url: file.url_private || file.permalink,
                alt_text: file.name || "Attached Image"
              });
            }
          } else {
            // 일반 파일인 경우
            fileBlocks.push({
              type: "section",
              text: {
                type: "mrkdwn",
                text: `📎 *${file.name || 'File'}*\n${file.permalink || 'File attached'}`
              },
              accessory: {
                type: "button",
                text: {
                  type: "plain_text",
                  text: "Download",
                  emoji: true
                },
                url: file.permalink || file.url_private, // URL로 이동
                action_id: `file_download_${file.id}`
              }
            });
          }
        }
        
        return fileBlocks;
      };

      // 카드형 Block Kit 메시지 생성 (UI 개선)
      const blocks = [
        {
          type: "header",
          text: {
            type: "plain_text",
            text: `${header || 'NEW'} Design Request Form`,
            emoji: true
          }
        },
        {
          type: "section",
          fields: [
            {
              type: "mrkdwn",
              text: `*👕 Team Name*\n${team}`
            },
            {
              type: "mrkdwn",
              text: `*📅 Request Date*\n${formattedDate}`
            }
          ]
        },
        // 의뢰 부위가 있는 경우에만 표시
        ...(scope ? [
          { type: "divider" },
          {
            type: "section",
            text: {
              type: "mrkdwn",
              text: `*🎯 Request Scope*\n${translatedScope}`
            },
            accessory: {
              type: "image",
              image_url: "https://api.slack.com/img/blocks/bkb_template_images/target.png",
              alt_text: "Target icon"
            }
          }
        ] : []),
        { type: "divider" },
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: `*🎨 Design Requests*\n${highlightedMainList.length > 0 ? highlightedMainList.map(line => `• ${line}`).join('\n') : '_No design requests_'}`
          },
          accessory: {
            type: "image",
            image_url: "https://api.slack.com/img/blocks/bkb_template_images/design.png",
            alt_text: "Design icon"
          }
        },
        // 파일이 있는 경우 파일 섹션 추가
        ...(files.length > 0 ? [
          { type: "divider" },
          {
            type: "section",
            text: {
              type: "mrkdwn",
              text: `*Attached Files (${files.length})*`
            }
          },
          ...await createFileBlocks(files)
        ] : []),
        {
          type: "actions",
          elements: [
            {
              type: "button",
              text: {
                type: "plain_text",
                text: "👀 Pending Review",
                emoji: true
              },
              style: "primary",
              action_id: "status_pending"
            },
            {
              type: "button",
              text: {
                type: "plain_text",
                text: "⚡ In Progress",
                emoji: true
              },
              style: "primary",
              action_id: "status_in_progress"
            },
            {
              type: "button",
              text: {
                type: "plain_text",
                text: "✅ Completed",
                emoji: true
              },
              style: "primary",
              action_id: "status_completed"
            },
            {
              type: "button",
              text: {
                type: "plain_text",
                text: "⚠️ Needs Revision",
                emoji: true
              },
              style: "danger",
              action_id: "status_needs_revision"
            }
          ]
        },
        // 상태 강조 블록 (초기값: Pending Review)
        {
          type: "section",
          block_id: "status_section",
          text: {
            type: "mrkdwn",
            text: `*Status:*
*👀 Pending Review*`
          }
        },
        // 작업자 context 블록 (초기값: 요청자)
        {
          type: "context",
          block_id: "assignee_section",
          elements: [
            {
              type: "mrkdwn",
              text: `*작업자:* <@${event.user}>`
            }
          ]
        }
      ];

      // 메인 채널에 메시지 전송
      const result = await client.chat.postMessage({
        channel: event.channel,
        thread_ts: event.ts,
        blocks,
        text: `${header ? header + ' ' : ''}Team Name: ${team} / ${main}`,
        token: context.botToken
      });

      // 채널별 아카이브 채널 매핑
      const archiveChannelMapping = {
        'C08UA5ZLK54': 'C08UQQMV56Y',  // 첫 번째 채널 → 첫 번째 아카이브
        'C092XSZ0GP2': 'C093DNNBQFM',  // 두 번째 채널 → 두 번째 아카이브
        'C08UQQMV56Y': 'C08UQQMV56Y',  // 첫 번째 아카이브 → 첫 번째 아카이브 (자체 매핑)
        'C093DNNBQFM': 'C093DNNBQFM'   // 두 번째 아카이브 → 두 번째 아카이브 (자체 매핑)
      };

      // 해당 채널의 아카이브 채널이 설정되어 있으면 저장
      const archiveChannelId = archiveChannelMapping[event.channel];
      if (archiveChannelId) {
        try {
          const archiveMessage = await client.chat.postMessage({
            channel: archiveChannelId,
            blocks: blocks,
            text: `${header ? header + ' ' : ''}Team Name: ${team} / ${main}`,
            token: context.botToken
          });
          
          // 아카이브 채널에 저장된 메시지를 자동으로 고정
          try {
            // 방법 1: pins.add API 사용
            await client.pins.add({
              channel: archiveChannelId,
              timestamp: archiveMessage.ts,
              token: context.botToken
            });
          } catch (pinError) {
            console.error(`pins.add 고정 실패: ${pinError.message}`);
            
            try {
              // 방법 2: Web API 직접 호출
              const response = await axios.post(
                'https://slack.com/api/pins.add',
                {
                  channel: archiveChannelId,
                  timestamp: archiveMessage.ts
                },
                {
                  headers: {
                    'Authorization': `Bearer ${context.botToken}`,
                    'Content-Type': 'application/json'
                  }
                }
              );
              
              if (!response.data.ok) {
                throw new Error(response.data.error || 'Unknown error');
              }
            } catch (webApiError) {
              console.error(`Web API 고정 실패: ${webApiError.message}`);
              
              // 방법 3: 고정 실패 시 대안으로 채널에 고정 알림 메시지 전송
              try {
                await client.chat.postMessage({
                  channel: archiveChannelId,
                  text: `📌 새로운 디자인 요청이 아카이브에 저장되었습니다. (고정 실패: ${webApiError.message})`,
                  thread_ts: archiveMessage.ts,
                  token: context.botToken
                });
              } catch (notifyError) {
                console.error(`고정 알림 메시지 전송 실패: ${notifyError.message}`);
              }
            }
          }
          
        } catch (error) {
          console.error(`아카이브 채널 저장 실패: ${error.message}`);
        }
      }
    } else {
      // 양식이 아니면 전체 메시지 번역만

      // 번역하지 않을 경우 처리
      if (targetLang === "None") {
        // 번역하지 않고 원본 그대로 유지
        return;
      }

      // 1. 오타 먼저 교정 (맨션이 있으면 내용만, 없으면 전체)
      const textToCorrect = hasMention ? contentText : text;
      const correctedText = isKorean(textToCorrect) ? correctTypos(textToCorrect) : textToCorrect;
      
      // 2. 고정 번역 딕셔너리는 이제 프롬프트의 가이드라인에 포함되어 있으므로 직접 번역
      let processedText = correctedText
        .replace(/-->|->|→/g, ' >> ')
        .replace(/\s+/g, ' ')
        .trim();
      
      // 번역이 필요한 줄인지 확인
      const hasKorean = /[가-힣]/.test(processedText);
      const hasJapanese = /[あ-んア-ン]/.test(processedText);
      
      let translatedContent;
      // 한국어/일본어가 있거나, 영어→한국어 번역이 필요한 경우 번역
      if (hasKorean || hasJapanese || targetLang === "Korean") {
        translatedContent = await translateText(processedText, targetLang);
      } else {
        translatedContent = processedText;
      }
      
      // 최종 결과: 맨션이 있으면 맨션 + 번역된 내용, 없으면 번역된 내용만
      const final = hasMention ? `${mentionText} ${translatedContent}` : translatedContent;
      
      const isThreadReply = !!event.thread_ts;
      
      // 번역 방향에 따라 결과 제목 다르게
      const resultTitle = targetLang === "English" ? "*Translation*" : "*번역 결과*";
      
      // 더 깔끔한 Block Kit 스타일 번역 메시지
      const blocks = [
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: `${resultTitle}\n> ${final}`
          }
        }
      ];
      
      await client.chat.postMessage({
        channel: event.channel,
        text: `${resultTitle.replace(/\*/g, '')}: ${final}`,
        blocks,
        thread_ts: isThreadReply ? event.thread_ts : undefined,
        token: context.botToken
      });
    }
  } catch (error) {
    console.error('오류 발생:', error);
  }
});

// 각 상태 버튼 핸들러에서 block_id로 상태 section을 찾아 업데이트
function updateStatusBlock(blocks, statusText) {
  const statusBlock = blocks.find(b => b.block_id === 'status_section');
  if (statusBlock) {
    statusBlock.text.text = statusText;
  }
}

// 작업자 정보 업데이트 함수
function updateAssigneeBlock(blocks, userId) {
  const assigneeBlock = blocks.find(b => b.block_id === 'assignee_section');
  if (assigneeBlock) {
    assigneeBlock.elements[0].text = `*작업자:* <@${userId}>`;
  }
}

// 버튼 클릭 인터랙션 처리
app.action('status_pending', async ({ ack, body, client, context }) => {
  await ack();
  try {
    const blocks = body.message.blocks;
    updateStatusBlock(blocks, `*Status:*\n*👀 Pending Review*`);
    updateAssigneeBlock(blocks, body.user.id);
    await client.chat.update({ 
      channel: body.channel.id, 
      ts: body.message.ts, 
      blocks: blocks, 
      text: "Design Request Form - Status: Pending Review",
      token: context.botToken 
    });
  } catch (error) {
    console.error('[status_pending] 상태 변경 중 오류:', error);
  }
});

app.action('status_in_progress', async ({ ack, body, client, context }) => {
  await ack();
  try {
    const blocks = body.message.blocks;
    updateStatusBlock(blocks, `*Status:*\n*⚡ In Progress*`);
    updateAssigneeBlock(blocks, body.user.id);
    await client.chat.update({ 
      channel: body.channel.id, 
      ts: body.message.ts, 
      blocks: blocks, 
      text: "Design Request Form - Status: In Progress",
      token: context.botToken 
    });
  } catch (error) {
    console.error('[status_in_progress] 상태 변경 중 오류:', error);
  }
});

app.action('status_completed', async ({ ack, body, client, context }) => {
  await ack();
  try {
    const blocks = body.message.blocks;
    updateStatusBlock(blocks, `*Status:*\n*✅ Completed*`);
    updateAssigneeBlock(blocks, body.user.id);
    await client.chat.update({ 
      channel: body.channel.id, 
      ts: body.message.ts, 
      blocks: blocks, 
      text: "Design Request Form - Status: Completed",
      token: context.botToken 
    });
  } catch (error) {
    console.error('[status_completed] 상태 변경 중 오류:', error);
  }
});

app.action('status_needs_revision', async ({ ack, body, client, context }) => {
  await ack();
  try {
    const blocks = body.message.blocks;
    updateStatusBlock(blocks, `*Status:*\n*⚠️ Needs Revision*`);
    updateAssigneeBlock(blocks, body.user.id);
    await client.chat.update({ 
      channel: body.channel.id, 
      ts: body.message.ts, 
      blocks: blocks, 
      text: "Design Request Form - Status: Needs Revision",
      token: context.botToken 
    });
  } catch (error) {
    console.error('[status_needs_revision] 상태 변경 중 오류:', error);
  }
});



// 서버 실행
(async () => {
  try {
    // 번역 시스템 초기화
    await translationSystem.initialize();
    
    const port = process.env.PORT || 3000;
    await app.start(port);
    console.log(`번역봇 실행 중 - http://localhost:${port}`);
  } catch (error) {
    console.error('서버 시작 실패:', error);
    process.exit(1);
  }
})();