const fs = require('fs');
const path = require('path');

// 번역 시스템 클래스
class TranslationSystem {
  constructor() {
    this.dictionaries = new Map();
    this.exceptions = [];
    this.rules = null;
    this.index = {
      exact: new Map(),
      regexes: []
    };
    this.guidelines = {
      base: '',
      ko2en: '',
      en2ko: ''
    };
  }

  // 서버 시작 시 모든 번역 데이터 로드
  async initialize() {
    try {
      await this.loadRules();
      await this.loadDictionaries();
      await this.loadGuidelines();
      this.buildIndex();
      console.log('번역 시스템 초기화 완료');
      console.log(`로드된 딕셔너리: ${this.dictionaries.size}개`);
      console.log(`인덱스된 정규식: ${this.index.regexes.length}개`);
    } catch (error) {
      console.error('번역 시스템 초기화 실패:', error);
      throw error;
    }
  }

  // 규칙 로드
  async loadRules() {
    const rulesPath = path.join(__dirname, 'translation', 'rules.json');
    const rulesData = fs.readFileSync(rulesPath, 'utf8');
    this.rules = JSON.parse(rulesData);
  }

  // 딕셔너리 파일들 로드
  async loadDictionaries() {
    const dictDir = path.join(__dirname, 'translation', 'dictionary');
    const files = fs.readdirSync(dictDir).filter(f => f.endsWith('.json'));
    
    for (const file of files) {
      const filePath = path.join(dictDir, file);
      const data = fs.readFileSync(filePath, 'utf8');
      const json = JSON.parse(data);
      
      // 우선순위에 따라 로드
      const priority = this.rules.priority.indexOf(file);
      const priorityOrder = priority === -1 ? 999 : priority;
      
      this.dictionaries.set(file, {
        data: json,
        priority: priorityOrder
      });
    }
  }

  // 가이드라인 로드
  async loadGuidelines() {
    const guidelineDir = path.join(__dirname, 'translation', 'guideline');
    
    try {
      this.guidelines.base = fs.readFileSync(path.join(guidelineDir, 'base.md'), 'utf8');
      this.guidelines.ko2en = fs.readFileSync(path.join(guidelineDir, 'ko2en.md'), 'utf8');
      this.guidelines.en2ko = fs.readFileSync(path.join(guidelineDir, 'en2ko.md'), 'utf8');
    } catch (error) {
      console.warn('가이드라인 파일 로드 실패:', error.message);
    }
  }

  // 빠른 조회를 위한 인덱스 빌드
  buildIndex() {
    // 예외 처리 패턴 로드
    const exceptionsData = this.dictionaries.get('exceptions.json');
    if (exceptionsData) {
      this.exceptions = exceptionsData.data.entries || [];
    }

    // 딕셔너리 인덱스 빌드
    const sortedDictionaries = Array.from(this.dictionaries.entries())
      .filter(([name]) => name !== 'exceptions.json')
      .sort((a, b) => a[1].priority - b[1].priority);

    for (const [fileName, dictData] of sortedDictionaries) {
      const entries = dictData.data.entries || [];
      
      for (const entry of entries) {
        const srcList = Array.isArray(entry.src) ? entry.src : [entry.src];
        
        for (const src of srcList) {
          // 정확한 매치용 맵
          this.index.exact.set(src.toLowerCase(), entry.tgt);
          
          // 정규식 패턴 생성 (단순한 매칭)
          const escapedSrc = src.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const pattern = new RegExp(escapedSrc, 'gi');
          
          this.index.regexes.push({
            pattern,
            target: entry.tgt,
            strict: entry.strict || false,
            tags: entry.tags || []
          });
        }
      }
    }
  }

  // 예외 처리 (보존할 내용들)
  preserveExceptions(text) {
    let preserved = text;
    const placeholders = [];
    let placeholderIndex = 0;

    // 단순한 접근: 측정값과 단위만 처리
    const measurementPattern = /\d+(\.\d+)?\s*(cm|mm|m|km|inch|ft|yd|px|pt|em|rem|vw|vh|kg|g|lb|oz|ml|l|L|gal|qt|pt|°C|°F|℃|℉|%)/gi;
    
    preserved = preserved.replace(measurementPattern, (match) => {
      const placeholder = `__EXCEPTION_${placeholderIndex}__`;
      placeholders.push({ placeholder, original: match });
      placeholderIndex++;
      return placeholder;
    });

    return { text: preserved, placeholders };
  }

  // 예외 복원
  restoreExceptions(text, placeholders) {
    let restored = text;
    
    // 긴 플레이스홀더부터 복원 (충돌 방지)
    placeholders.sort((a, b) => b.placeholder.length - a.placeholder.length);
    
    for (const { placeholder, original } of placeholders) {
      // 정확한 매치를 위해 단어 경계 고려
      const escapedPlaceholder = placeholder.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      
      // 단어 경계가 있는 경우
      const wordBoundaryPattern = new RegExp(`\\b${escapedPlaceholder}\\b`, 'g');
      restored = restored.replace(wordBoundaryPattern, original);
      
      // 단어 경계가 없는 경우 (예: "__EXCEPTION_0__"이 단독으로 있는 경우)
      const directPattern = new RegExp(escapedPlaceholder, 'g');
      restored = restored.replace(directPattern, original);
    }
    
    return restored;
  }

  // 고정 딕셔너리 적용
  applyFixedDictionary(text) {
    let processed = text;
    
    // 정규식 패턴으로 치환 (우선순위: 긴 패턴부터)
    const sortedRegexes = this.index.regexes
      .sort((a, b) => {
        const aLen = a.pattern.source.length;
        const bLen = b.pattern.source.length;
        return bLen - aLen;
      });

    for (const { pattern, target, strict } of sortedRegexes) {
      // 정규식의 lastIndex를 리셋하고 매칭 확인
      pattern.lastIndex = 0;
      if (pattern.test(processed)) {
        pattern.lastIndex = 0; // 다시 리셋
        // 단순한 치환
        processed = processed.replace(pattern, target);
      }
    }

    return processed;
  }

  // 가이드라인 기반 프롬프트 생성
  generatePrompt(text, targetLang) {
    const baseGuideline = this.guidelines.base;
    const directionGuideline = targetLang === 'English' ? this.guidelines.ko2en : this.guidelines.en2ko;
    
    let prompt = `${baseGuideline}\n\n${directionGuideline}\n\n`;
    
    if (targetLang === 'English') {
      prompt += `Translate the following Korean/Japanese text to natural English:\n\n"${text}"\n\n`;
    } else {
      prompt += `Translate the following English text to natural Korean:\n\n"${text}"\n\n`;
    }
    
    // 예외 처리 플레이스홀더에 대한 특별 지시사항 추가
    if (text.includes('__EXCEPTION_')) {
      prompt += `\n\nCRITICAL: The text contains __EXCEPTION_숫자__ placeholders. These MUST be preserved exactly as they are. Do NOT translate, modify, or change these placeholders in any way. They are used to preserve measurements, units, and special characters.\n\n`;
    }
    
    prompt += `Return ONLY the translated text, no explanations.\n\nTranslation:`;
    
    return prompt;
  }

  // 후처리 검증
  postValidate(translatedText, originalText) {
    let validated = translatedText;
    
    // 단위 보존 검증
    const unitPattern = /\d+(\.\d+)?\s*(cm|mm|m|km|inch|ft|yd|px|pt|em|rem|vw|vh|kg|g|lb|oz|ml|l|gal|qt|pt|°C|°F|℃|℉|%)/gi;
    const originalUnits = originalText.match(unitPattern) || [];
    const translatedUnits = translatedText.match(unitPattern) || [];
    
    // 단위가 누락된 경우 원본에서 복원
    for (const unit of originalUnits) {
      if (!translatedUnits.includes(unit)) {
        // 단위가 번역에서 누락된 경우 처리 로직
        console.warn(`단위 누락 감지: ${unit}`);
      }
    }
    
    // 띄어쓰기 검증
    validated = validated.replace(/\s+/g, ' ').trim();
    
    return validated;
  }

  // 전체 번역 파이프라인
  async translatePipeline(inputText, targetLang) {
    try {
      // 1. 전처리: 예외 보존
      const { text: preprocessed, placeholders } = this.preserveExceptions(inputText);
      
      // 2. 고정 딕셔너리 적용
      const fixed = this.applyFixedDictionary(preprocessed);
      
      // 3. LLM 번역 (기존 translateText 함수 사용)
      const llmTranslated = await this.callLLM(fixed, targetLang);
      
      // 4. 예외 복원
      const restored = this.restoreExceptions(llmTranslated, placeholders);
      
      // 5. 후처리 검증
      const final = this.postValidate(restored, inputText);
      
      return final;
    } catch (error) {
      console.error('번역 파이프라인 오류:', error);
      return inputText; // 실패 시 원본 반환
    }
  }

  // LLM 호출 (기존 translateText 함수와 연동)
  async callLLM(text, targetLang) {
    // 기존 translateText 함수를 사용하되, 프롬프트만 새로 생성
    const prompt = this.generatePrompt(text, targetLang);
    
    // Gemini API 호출 (기존 로직 재사용)
    try {
      const GoogleGenerativeAI = require('@google/generative-ai').GoogleGenerativeAI;
      const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
      const model = genAI.getGenerativeModel({ model: "gemini-2.5-flash" });
      
      const result = await model.generateContent(prompt);
      const response = await result.response;
      const translatedText = response.text().trim();
      
      return translatedText || text;
    } catch (error) {
      console.error('LLM 호출 오류:', error);
      return text;
    }
  }

  // 핫 리로드 (개발 중 딕셔너리 변경 시)
  async hotReload() {
    console.log('번역 시스템 핫 리로드 시작...');
    await this.initialize();
    console.log('번역 시스템 핫 리로드 완료');
  }
}

// 싱글톤 인스턴스
const translationSystem = new TranslationSystem();

module.exports = translationSystem;
