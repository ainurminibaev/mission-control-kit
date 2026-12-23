// 0.6.29: каскада нет в выборе на машине вне его списка — как Claude там, где он не установлен.
// BB (`experimental_visibility: 'installed'`) спрашивает мост provider/health и скрывает провайдера
// при `not_installed`. Сервер каскада сообщает мосту о чужой машине переменной окружения; признак
// не дошёл — каскад виден, а ход остановит foreignMachineRefusal.
export const FOREIGN_MACHINE_ENV = 'BB_CASCADE_FOREIGN_MACHINE';

/** Ответ моста на provider/health. Сам Claude не проверяется: ступень может быть на другой машине. */
export function machineHealth(params: unknown) {
  const env = (params as { envVars?: Record<string, unknown> } | null | undefined)?.envVars;
  const foreign = env?.[FOREIGN_MACHINE_ENV] === '1';
  return {
    supported: true as const,
    health: {
      status: foreign ? 'not_installed' as const : 'ready' as const,
      statusMessage: foreign ? 'Этой машины нет в списке каскада (Настройки → Плагины → Каскад подписок → Машины).' : null,
      accountEmail: null, planLabel: null, installedVersion: null, minimumSupportedVersion: null,
      loginCommand: null, canInstall: false, canUpdate: false,
    },
  };
}
