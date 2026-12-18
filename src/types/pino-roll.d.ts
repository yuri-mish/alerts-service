// Типи для pino-roll (пакет без власних .d.ts): лише опції, які використовуємо в src/core/log.ts.
// eslint-disable-next-line no-restricted-syntax -- оголошення типів стороннього пакета (не runtime-namespace)
declare module 'pino-roll' {
  type PinoRollOptions = {
    /** Шлях без дати й номера: <file>.<дата>.<номер>.log */
    file: string;
    /** 'daily' | 'hourly' | мілісекунди */
    frequency?: 'daily' | 'hourly' | number;
    /** Розмір файлу, після якого - новий файл: '20m', '1g' */
    size?: string | number;
    /** Формат дати в імені файлу (date-fns), напр. 'yyyy-MM-dd' */
    dateFormat?: string;
    mkdir?: boolean;
    /** Скільки файлів лишати; removeOtherLogFiles - рахувати й файли попередніх запусків процесу */
    limit?: { count?: number; removeOtherLogFiles?: boolean };
  };
  type PinoRollStream = import('pino').DestinationStream &
    NodeJS.EventEmitter & {
      flushSync: () => void;
      /** Дескриптор файлу; -1, доки файл ще відкривається (тоді буде подія 'ready') */
      fd: number;
    };
  const pinoRoll: (options: PinoRollOptions) => Promise<PinoRollStream>;
  export default pinoRoll;
}
