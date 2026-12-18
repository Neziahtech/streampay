package com.streampay.sdk.internal;

/** Language-neutral reference to a spec type, used by the runtime codec. */
public record TypeRef(String kind, String name, TypeRef item, TypeRef ok, TypeRef err) {
    public static TypeRef primitive(String name) {
        return new TypeRef("primitive", name, null, null, null);
    }

    public static TypeRef named(String name) {
        return new TypeRef("named", name, null, null, null);
    }

    public static TypeRef vec(TypeRef item) {
        return new TypeRef("vec", null, item, null, null);
    }

    public static TypeRef option(TypeRef item) {
        return new TypeRef("option", null, item, null, null);
    }

    public static TypeRef result(TypeRef ok, TypeRef err) {
        return new TypeRef("result", null, null, ok, err);
    }
}
