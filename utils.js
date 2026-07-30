export function normalizePhoneNumber(number) {
    return number.replace(/[^0-9]/g, '');
}
