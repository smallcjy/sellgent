export type SensitiveInputReason = 'secret_or_authentication_material' | 'runtime_value';
export type SensitiveInputAssessment =
  | { kind: 'safe' }
  | { kind: 'rejected'; reason: SensitiveInputReason; message: string };

const secretPattern = /(?:authorization\s*:\s*bearer|\b(?:api[_ -]?key|access[_ -]?token|refresh[_ -]?token|session[_ -]?token|password|passcode|otp|one[- ]time password)\s*[=:]|\bcookie\s*:|-----begin [a-z ]*private key-----)/i;
const assignmentPattern = /\b(?:email|phone|address|price|name|customer)\s*[=:]\s*[^\s]{2,}/i;

export class SensitiveInputGuard {
  assess(raw: string, phase: 'conversation' | 'runtime_input_example' = 'conversation'): SensitiveInputAssessment {
    if (secretPattern.test(raw)) {
      return { kind: 'rejected', reason: 'secret_or_authentication_material', message: 'Sensitive authentication material cannot be accepted here.' };
    }
    if (phase === 'runtime_input_example' && assignmentPattern.test(raw)) {
      return { kind: 'rejected', reason: 'runtime_value', message: 'Provide a semantic runtime-input purpose, not a runtime value.' };
    }
    return { kind: 'safe' };
  }
}
