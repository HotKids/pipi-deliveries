package me.pipi.deliveries.data;

public final class ExpressPhoneBindingPolicy {
    public static final int MAX_BOUND_PHONE_COUNT = 5;

    private ExpressPhoneBindingPolicy() {}

    public static String digits(String phone) {
        return phone == null ? "" : phone.replaceAll("\\D", "");
    }

    public static boolean isValid(String digits) {
        return digits.matches("^1[3-9]\\d{9}$");
    }

    public static String requirePhone(String phone) {
        String number = digits(phone);
        if (!isValid(number)) throw new IllegalArgumentException("请输入有效的手机号");
        return number;
    }

    public static boolean hasCapacity(int currentCount) {
        return currentCount < MAX_BOUND_PHONE_COUNT;
    }

    public static void requireWithinLimit(int phoneCount) {
        if (phoneCount > MAX_BOUND_PHONE_COUNT) {
            throw new IllegalArgumentException(limitMessage());
        }
    }

    public static String limitMessage() {
        return "最多可绑定 " + MAX_BOUND_PHONE_COUNT + " 个手机号";
    }
}
